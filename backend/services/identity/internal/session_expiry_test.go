package identity

import (
	"context"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
)

func TestVisitorSessionExpiresWhileLocked(t *testing.T) {
	dsn := os.Getenv("BANYA_VISITOR_TEST_DB")
	if dsn == "" {
		t.Skip("requires isolated Identity database")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, dsn)
	require.NoError(t, err)
	defer db.Close()
	id, token := uuid.NewString(), "v1."+platform.RandomToken()
	_, err = db.Exec(ctx, `WITH v AS (INSERT INTO visitors(id,phone) VALUES($1,$1::uuid::text) RETURNING id)
 INSERT INTO visitor_sessions(id,visitor_id,digest,expires_at) SELECT $2,id,$3,clock_timestamp()+interval '1 second' FROM v`, id, uuid.NewString(), platform.Hash(token))
	require.NoError(t, err)
	defer db.Exec(context.Background(), "DELETE FROM visitors WHERE id=$1", id)
	defer db.Exec(context.Background(), "DELETE FROM visitor_sessions WHERE visitor_id=$1", id)
	r := httptest.NewRequestWithContext(ctx, "POST", "/", nil)
	r.Header.Set("Authorization", "Bearer "+token)
	got, err := visitorSession(r, db, false)
	require.NoError(t, err)
	require.Equal(t, id, got)
	tx, err := db.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(context.Background())
	_, err = tx.Exec(ctx, "SELECT id FROM visitors WHERE id=$1 FOR UPDATE", id)
	require.NoError(t, err)
	waiter, err := db.Begin(ctx)
	require.NoError(t, err)
	pid := int32(waiter.Conn().PgConn().PID())
	result := make(chan error, 1)
	go func() {
		_, e := visitorSession(r, waiter, true)
		_ = waiter.Rollback(context.Background())
		result <- e
	}()
	require.Eventually(t, func() bool {
		var waiting bool
		return tx.QueryRow(ctx, `SELECT pg_backend_pid()=ANY(pg_blocking_pids($1))`, pid).Scan(&waiting) == nil && waiting
	}, 2*time.Second, 10*time.Millisecond)
	_, err = tx.Exec(ctx, "SELECT pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp()))+0.02) FROM visitor_sessions WHERE visitor_id=$1", id)
	require.NoError(t, err)
	require.NoError(t, tx.Commit(ctx))
	require.ErrorIs(t, <-result, visitorDenied)
	_, err = visitorSession(r, db, false)
	require.ErrorIs(t, err, visitorDenied)
}

func TestOwnerSessionConcurrentRevocation(t *testing.T) {
	dsn := os.Getenv("BANYA_VISITOR_TEST_DB")
	if dsn == "" {
		t.Skip("requires isolated Identity database")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, dsn)
	require.NoError(t, err)
	defer db.Close()
	for _, mode := range []string{"revoked", "expired", "valid"} {
		t.Run(mode, func(t *testing.T) {
			a := platform.Admin{ID: uuid.NewString(), SessionID: uuid.NewString(), Role: "owner"}
			_, err := db.Exec(ctx, `WITH a AS (INSERT INTO admins(id,username,role,password_hash) VALUES($1,$2,'owner','disabled') RETURNING id)
 INSERT INTO sessions(admin_id,id,token_hash,csrf_hash,expires_at) SELECT id,$3,$4,'',clock_timestamp()+interval '1 hour' FROM a`, a.ID, uuid.NewString(), a.SessionID, uuid.NewString())
			require.NoError(t, err)
			defer db.Exec(context.Background(), "DELETE FROM admins WHERE id=$1", a.ID)
			defer db.Exec(context.Background(), "DELETE FROM sessions WHERE admin_id=$1", a.ID)
			if mode == "expired" {
				_, err = db.Exec(ctx, "UPDATE sessions SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", a.SessionID)
				require.NoError(t, err)
			}
			blocker, err := db.Begin(ctx)
			require.NoError(t, err)
			defer blocker.Rollback(context.Background())
			_, err = blocker.Exec(ctx, "SELECT id FROM sessions WHERE id=$1 FOR UPDATE", a.SessionID)
			require.NoError(t, err)
			tx, err := db.Begin(ctx)
			require.NoError(t, err)
			pid := int32(tx.Conn().PgConn().PID())
			done := make(chan error, 1)
			go func() { e := ownerTransaction(ctx, tx, a); _ = tx.Rollback(context.Background()); done <- e }()
			var waiting bool
			for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
				select {
				case <-done:
					t.Fatal("authorization completed before the session lock was released")
				default:
				}
				require.NoError(t, blocker.QueryRow(ctx, `SELECT pg_backend_pid()=ANY(pg_blocking_pids($1))`, pid).Scan(&waiting))
				if waiting {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			require.True(t, waiting)
			switch mode {
			case "revoked":
				_, err = blocker.Exec(ctx, "DELETE FROM sessions WHERE id=$1", a.SessionID)
			case "expired":
				_, err = blocker.Exec(ctx, "SELECT pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp()))+0.02) FROM sessions WHERE id=$1", a.SessionID)
			}
			require.NoError(t, err)
			require.NoError(t, blocker.Commit(ctx))
			err = <-done
			if mode == "valid" {
				require.NoError(t, err)
			} else {
				var api *platform.APIError
				require.ErrorAs(t, err, &api)
				require.Equal(t, 403, api.Status)
			}
		})
	}
}
