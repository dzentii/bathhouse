package booking

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
)

func TestClosureGroupSelection(t *testing.T) {
	o := Order{Status: "confirmed", BookingSource: "web", Amount: 350, Quote: Quote{Mode: "session", Resources: []Resource{{ID: "a"}, {ID: "b"}, {ID: "c"}}, Groups: []AdmissionGroup{{Guardian: 1, Seats: []int{1, 3}, Guests: 2, Amount: 250}, {Guardian: 2, Seats: []int{2}, Guests: 1, Amount: 100}}}}
	for _, tc := range []struct {
		id     string
		exited []int
		group  bool
		want   []int
	}{
		{"c", nil, false, []int{1, 3}}, {"a", nil, false, []int{1, 3}}, {"b", nil, false, []int{2}},
		{"", []int{1}, false, []int{2}}, {"c", []int{1}, false, nil}, {"c", nil, true, []int{1, 2, 3}}, {"", []int{0}, true, nil},
	} {
		seats, err := affectedSeats(o, tc.id, tc.exited, tc.group)
		require.NoError(t, err)
		require.Equal(t, tc.want, seats)
	}
	o.Returned = []int{2}
	seats, err := affectedSeats(o, "", nil, false)
	require.NoError(t, err)
	require.Equal(t, []int{1, 3}, seats)
	o.Quote.Groups[0].Seats = []int{1, 4}
	_, err = affectedSeats(o, "", nil, false)
	require.Error(t, err)
}
func TestClosureSaunaNoPenalty(t *testing.T) {
	now := time.Now()
	for _, deposit := range []int64{0, 501} {
		o := Order{Status: "confirmed", BookingSource: "web", Amount: 1001, DepositPaid: deposit, Quote: Quote{Mode: "sauna", Resources: []Resource{{ID: "room"}}}, Selection: Selection{StartsAt: now.Add(time.Hour)}}
		normal, err := refundFor(o, nil, now)
		require.NoError(t, err)
		require.Positive(t, normal.Withheld)
		for _, at := range []time.Time{now, o.Selection.StartsAt, o.Selection.StartsAt.Add(time.Minute)} {
			v, err := calculateRefund(o, []int{1}, at, true)
			require.NoError(t, err)
			require.Zero(t, v.Withheld)
			require.Equal(t, o.received(), v.Amount)
		}
	}
}

func checkClosureMigration(t *testing.T, db *pgxpool.Pool, legacy string) {
	ctx := context.Background()
	tx, err := db.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx)
	down, err := os.ReadFile("../migrations/000030_closures.down.sql")
	require.NoError(t, err)
	_, err = tx.Exec(ctx, string(down))
	require.NoError(t, err)
	up, err := os.ReadFile("../migrations/000030_closures.up.sql")
	require.NoError(t, err)
	_, err = tx.Exec(ctx, string(up))
	require.NoError(t, err)
	o, err := getOrder(ctx, tx, legacy, false)
	require.NoError(t, err)
	require.Zero(t, o.ClosureDue)
	require.Empty(t, o.ClosureReason)
	require.EqualValues(t, 731, o.Amount)
	_, err = tx.Exec(ctx, `INSERT INTO closures(id,bath_id,mode,starts_at,ends_at,public_reason,actor_id)
 VALUES($1,1,'pause',now(),now()+interval '1 hour','Test',$2)`, uuid.NewString(), uuid.NewString())
	require.NoError(t, err)
	_, err = tx.Exec(ctx, string(down))
	require.ErrorContains(t, err, "Cannot remove closure history")
}
