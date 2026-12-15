package identity

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
)

func TestPrivateInbox(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("VISITOR_TEST_INBOX", dir)
	s := Service{Config: platform.Config{Env: "production"}}
	require.Empty(t, s.inbox())
	s.Config.Env = "development"
	require.Equal(t, dir, s.inbox())
	id := uuid.NewString()
	require.NoError(t, os.Chmod(dir, 0755))
	require.Error(t, deliverFile(dir, id, nil))
	require.NoError(t, os.Chmod(dir, 0700))
	require.NoError(t, deliverFile(dir, id, []byte("first")))
	require.NoError(t, deliverFile(dir, id, []byte("duplicate")))
	file := filepath.Join(dir, id+".otp")
	data, err := os.ReadFile(file)
	require.NoError(t, err)
	require.Equal(t, "first", string(data))
	st, err := os.Stat(file)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0600), st.Mode().Perm())
}

func TestVisitorQueueRetry(t *testing.T) {
	dsn := os.Getenv("BANYA_VISITOR_TEST_DB")
	if dsn == "" {
		t.Skip("requires isolated Identity database")
	}
	ctx := context.Background()
	db, err := pgxpool.New(ctx, dsn)
	require.NoError(t, err)
	defer db.Close()
	s := Service{DB: db, Config: platform.Config{InternalKey: platform.RandomToken()}}
	id := uuid.NewString()
	defer db.Exec(ctx, "DELETE FROM visitor_codes WHERE id=$1", id)
	payload, err := platform.SealNotification(s.Config.InternalKey, []byte("delivery"))
	require.NoError(t, err)
	_, err = db.Exec(ctx, `WITH c AS (INSERT INTO visitor_codes(id,phone,purpose,binding,digest) VALUES($1,'synthetic','register','','') RETURNING id)
 INSERT INTO visitor_notifications(id,payload) SELECT id,$2 FROM c`, id, payload)
	require.NoError(t, err)
	dir := filepath.Join(t.TempDir(), "inbox")
	require.True(t, s.deliver(ctx, dir))
	var n int
	require.NoError(t, db.QueryRow(ctx, "SELECT attempts FROM visitor_notifications WHERE id=$1 AND next_try>now()", id).Scan(&n))
	require.Equal(t, 1, n)
	require.NoError(t, os.Mkdir(dir, 0700))
	require.False(t, s.deliver(ctx, dir))
	_, err = db.Exec(ctx, "UPDATE visitor_notifications SET next_try=now() WHERE id=$1", id)
	require.NoError(t, err)
	done := make(chan bool, 2)
	for range 2 {
		go func() { done <- s.deliver(ctx, dir) }()
	}
	require.NotEqual(t, <-done, <-done)
	require.NoError(t, db.QueryRow(ctx, "SELECT attempts FROM visitor_notifications WHERE id=$1 AND payload IS NULL AND delivered_at IS NOT NULL", id).Scan(&n))
}
