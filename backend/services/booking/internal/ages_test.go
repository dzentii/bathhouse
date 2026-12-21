package booking

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
)

func TestAgePolicy(t *testing.T) {
	for _, a := range []AgePolicy{{0, 0, 8}, {0, 8, 8}, {0, 10, 8}, {0, 3, 19}} {
		require.Error(t, a.validate())
	}
	d := sauna()
	d.Mode = "session"
	d.AgePolicy = AgePolicy{ChildFrom: 4, FullFrom: 10}
	d.Schedule.Week["3"] = []Slot{{Start: "09:00", End: "11:00", Gender: "mixed"}}
	r := &d.Tariffs.Rules[0]
	r.DurationMinutes = 120
	r.Adult = 10000
	r.Child = 3500
	s := visit()
	s.StartsAt = local("2026-11-11 09:00")
	s.EndsAt = s.StartsAt.Add(2 * time.Hour)
	s.Guests = []Guest{{18, 1}, {3, 1}, {4, 1}, {9, 1}, {10, 1}}
	now := local("2026-11-10 00:00")
	require.Error(t, ValidateSelection(d, s, now, true))
	s.ResourceIDs = []string{"a", "b"}
	require.NoError(t, ValidateSelection(d, s, now, true))
	q, err := Calculate(d, s, nil)
	require.NoError(t, err)
	require.Equal(t, int64(27000), q.Amount)
	_, n, sum := walkPrice(walkPolicy{AgePolicy: d.AgePolicy, Price: r.Adult, Child: &r.Child}, s.Guests)
	require.Equal(t, 5, n)
	require.Equal(t, q.Amount, sum)
	d.FullFrom = 9
	require.Equal(t, 10, q.Ages.FullFrom)
	require.Error(t, ValidateSelection(d, s, now, true))
	d.FullFrom = 10
	d.ChildFrom = 3
	changed, err := Calculate(d, s, nil)
	require.NoError(t, err)
	require.NotEqual(t, q.PriceHash, changed.PriceHash)
}
func TestBookingBankDeadlineAndCapacity(t *testing.T) {
	dsn := os.Getenv("BANK_TEST_DB")
	if dsn == "" {
		t.Skip("requires disposable postgres")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	require.NoError(t, err)
	defer pool.Close()
	schema := "booking_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	_, err = pool.Exec(ctx, "CREATE SCHEMA "+schema)
	require.NoError(t, err)
	defer pool.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE")
	cfg := pool.Config()
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	cfg.MaxConns = 4
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	require.NoError(t, err)
	defer db.Close()
	files, err := filepath.Glob("../migrations/*.up.sql")
	require.NoError(t, err)
	legacy := uuid.NewString()
	for _, f := range files {
		if strings.Contains(f, "000031_") {
			_, err = db.Exec(ctx, `INSERT INTO order_history(order_id,action,details) VALUES($1,'order.updated','{"buyer_changed":true}')`, legacy)
			require.NoError(t, err)
		}
		if strings.Contains(f, "000025_") {
			_, err = db.Exec(ctx, `INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,amount_kopecks,starts_at,ends_at,confirmed_at,ticket_hash,ticket_expires_at)
 VALUES($1,'d','confirmed','','legacy','','{}','{}','{}',731,now()-interval '2 days',now()-interval '1 day',now(),'legacy',now()+interval '1 day')`, legacy)
			require.NoError(t, err)
			_, err = db.Exec(ctx, `INSERT INTO payment_decisions(payment_id,order_id,status,reason) VALUES($1,$2,'accepted','')`, uuid.NewString(), legacy)
			require.NoError(t, err)
		}
		if strings.Contains(f, "000022_") {
			_, err = db.Exec(ctx, `INSERT INTO departments(id,bath_id,bath_name,bath_address,name,mode,base_guests,max_guests,schedule,tariffs) VALUES('d',1,'b','a','s','session',1,4,'{}','{}')`)
			require.NoError(t, err)
		}
		b, e := os.ReadFile(f)
		require.NoError(t, e)
		_, e = db.Exec(ctx, string(b))
		require.NoError(t, e, f)
		if strings.Contains(f, "000029_") {
			t.Run("handoff_rollback", func(t *testing.T) { checkHandoffRollback(t, db, legacy) })
		}
	}
	// checkClosureMigration reads orders using the current application projection.
	t.Run("closure_rollback", func(t *testing.T) { checkClosureMigration(t, db, legacy) })
	var intact bool
	require.NoError(t, db.QueryRow(ctx, `SELECT visitor_id IS NULL AND original_phone='' AND ticket_hash='legacy' AND `+ledgerMatches+` FROM orders o WHERE id=$1`, legacy).Scan(&intact))
	require.True(t, intact)
	d, err := department(ctx, db, "d", false)
	require.NoError(t, err)
	require.Equal(t, AgePolicy{ChildFrom: 3, FullFrom: 8}, d.AgePolicy)
	_, err = db.Exec(ctx, "UPDATE departments SET full_from_age=3 WHERE id='d'")
	require.Error(t, err)
	s := Service{DB: db, Config: platform.Config{TicketKey: uuid.NewString()}}
	start := time.Now().Add(time.Hour)
	end := start.Add(time.Hour)
	testSplitEvents(t, ctx, &s, start, end)
	testRefundRecovery(t, ctx, &s, legacy)
	for _, timely := range []bool{false, true} {
		id := uuid.NewString()
		_, err = db.Exec(ctx, `INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,amount_kopecks,starts_at,ends_at,created_at,held_at,pay_until,expires_at) VALUES($1,'d','held','',$2,'','{"guests":[{"age":18,"count":1},{"age":2,"count":2}]}','{}','{}',100,$3,$4,now()-interval '10 minutes',now()-interval '10 minutes',now()-interval '10 seconds',now()+interval '50 seconds')`, id, id, start, end)
		require.NoError(t, err)
		paid := time.Now()
		if timely {
			paid = paid.Add(-20 * time.Second)
		}
		data, _ := json.Marshal(platform.PaymentResult{PaymentID: uuid.NewString(), OrderID: id, Outcome: "success", Amount: 100, Currency: "RUB", DepositedAt: &paid})
		event := platform.Event{ID: uuid.NewString(), Type: "payment.result", OccurredAt: time.Now(), Data: data}
		require.NoError(t, s.HandleEvent(ctx, event))
		require.NoError(t, s.HandleEvent(ctx, event))
		var ticket bool
		require.NoError(t, db.QueryRow(ctx, "SELECT ticket_hash IS NOT NULL FROM orders WHERE id=$1", id).Scan(&ticket))
		require.Equal(t, timely, ticket)
		if timely {
			_, err = db.Exec(ctx, "INSERT INTO resources(id,department_id,label,x,y) VALUES('a','d','A',1,1)")
			require.NoError(t, err)
			tx, e := db.Begin(ctx)
			require.NoError(t, e)
			defer tx.Rollback(ctx)
			sel := Selection{ResourceIDs: []string{"a"}, StartsAt: start, EndsAt: end, Guests: []Guest{{18, 1}}}
			require.NoError(t, allocateOrder(ctx, tx, d, id, sel))
			require.NoError(t, checkCapacity(ctx, tx, d, uuid.NewString(), sel))
			sel.Guests = append(sel.Guests, Guest{1, 1})
			require.Error(t, checkCapacity(ctx, tx, d, uuid.NewString(), sel))
		}
	}
}

func TestScheduledAgeBoundaries(t *testing.T) {
	now := local("2027-01-01 23:59")
	a := AgePolicy{ChildFrom: 4, FullFrom: 10, MaxMinors: 2}
	change := AgeChange{From: "2027-01-02", AgePolicy: a}
	p := AdmissionPolicy{AgePolicy: AgePolicy{ChildFrom: 3, FullFrom: 8}, AgeSchedule: []AgeChange{change}}
	require.NoError(t, validateAgeSchedule(p.AgeSchedule, now))
	require.Error(t, validateAgeSchedule([]AgeChange{change, change}, now))
	require.Error(t, validateAgeSchedule(p.AgeSchedule, now.Add(time.Minute)))
	require.Equal(t, 8, p.rulesAt(now.UTC()).FullFrom)
	after := p.rulesAt(now.Add(time.Minute).UTC())
	require.Equal(t, a, after.AgePolicy)
	require.Empty(t, after.AgeSchedule)
	require.Len(t, p.AgeSchedule, 1)
	require.True(t, a.accompanied(a.count([]Guest{{18, 1}, {17, 1}, {1, 1}})))
	require.False(t, a.accompanied(a.count([]Guest{{18, 1}, {17, 1}, {1, 2}})))
}
