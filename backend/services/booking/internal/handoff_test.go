package booking

import (
	"context"
	"os"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
)

func checkHandoffRollback(t *testing.T, db *pgxpool.Pool, legacy string) {
	ctx := context.Background()
	tx, err := db.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx)
	shift, id := uuid.NewString(), uuid.NewString()
	_, err = tx.Exec(ctx, `INSERT INTO cash_shifts(id,bath_id,actor_id,actor_name,opening_kopecks) VALUES($1,1,$2,'test',0)`, shift, uuid.NewString())
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,amount_kopecks,starts_at,ends_at,held_at,expires_at,booking_source,staff_actor_id,handoff_shift_id)
 VALUES($1,'d','held','','handoff','','{}','{}','{}',900,now()+interval '1 hour',now()+interval '2 hours',now(),now()+interval '5 minutes','cashier',$2,$3)`, id, uuid.NewString(), shift)
	require.NoError(t, err)
	down, err := os.ReadFile("../migrations/000029_handoff.down.sql")
	require.NoError(t, err)
	sp, err := tx.Begin(ctx)
	require.NoError(t, err)
	_, err = sp.Exec(ctx, string(down))
	require.ErrorContains(t, err, "Resolve active cashier handoffs")
	require.NoError(t, sp.Rollback(ctx))
	_, err = tx.Exec(ctx, "UPDATE orders SET handoff_shift_id=NULL WHERE id=$1", id)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, string(down))
	require.NoError(t, err)
	up, err := os.ReadFile("../migrations/000029_handoff.up.sql")
	require.NoError(t, err)
	_, err = tx.Exec(ctx, string(up))
	require.NoError(t, err)
	var count int
	require.NoError(t, tx.QueryRow(ctx, `SELECT count(*) FROM orders WHERE handoff_shift_id IS NULL AND
 ((id=$1 AND status='confirmed' AND ticket_hash='legacy') OR (id=$2 AND status='held' AND amount_kopecks=900))`, legacy, id).Scan(&count))
	require.Equal(t, 2, count)
}
