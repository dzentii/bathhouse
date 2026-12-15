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
	result := make(chan error, 1)
	go func() { _, e := visitorSession(r, db, true); result <- e }()
	require.Eventually(t, func() bool {
		var waiting bool
		return tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)))`).Scan(&waiting) == nil && waiting
	}, 2*time.Second, 10*time.Millisecond)
	_, err = tx.Exec(ctx, "SELECT pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp()))+0.02) FROM visitor_sessions WHERE visitor_id=$1", id)
	require.NoError(t, err)
	require.NoError(t, tx.Commit(ctx))
	require.ErrorIs(t, <-result, visitorDenied)
	_, err = visitorSession(r, db, false)
	require.ErrorIs(t, err, visitorDenied)
}
