package booking

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestSaunaDepositRounding(t *testing.T) {
	d := sauna()
	for i := range d.Tariffs.Rules {
		d.Tariffs.Rules[i].Hourly = 10001
	}
	sel := visit()
	old, err := Calculate(d, sel, nil)
	require.NoError(t, err)
	require.Zero(t, old.Deposit)
	d.DepositPercent = 50
	q, err := Calculate(d, sel, []Resource{{ID: "whole"}})
	require.NoError(t, err)
	require.EqualValues(t, 5001, q.Deposit)
	require.EqualValues(t, 10001, q.Amount)
	o := Order{BookingSource: "web", Status: "confirmed", Amount: q.Amount, DepositPaid: q.Deposit, Selection: sel, Quote: q}
	require.EqualValues(t, 5000, o.due())
	for hours, fee := range map[int]int64{12: 0, 4: 500, 3: 1250} {
		p, err := refundFor(o, nil, sel.StartsAt.Add(-time.Duration(hours)*time.Hour))
		require.NoError(t, err)
		require.Equal(t, fee, p.Withheld)
		require.Equal(t, q.Deposit-fee, p.Amount)
	}
	o.Returned = []int{1}
	require.Zero(t, o.due())
}

func TestSplitReconciliation(t *testing.T) {
	o := bookedOrder{Valid: true, Refund: 9000, Legs: []bookedLeg{{"b", "balance", 5000}, {"d", "deposit", 5001}}}
	a := platform.LedgerEntry{ID: "b", Provider: "alfa_emulator", Part: "balance", Status: "accepted", Outcome: "success", Amount: 5000, Currency: "RUB", Target: 5000, Refunded: 5000}
	b := a
	b.ID = "d"
	b.Part = "deposit"
	b.Amount = 5001
	b.Target = 0
	b.Refunded = 0
	check := func(want string) {
		t.Helper()
		require.Equal(t, want, compareLedger(o, []platform.LedgerEntry{b, a}).State)
	}
	check("refund_not_received")
	b.Target = 4000
	check("refund_pending")
	b.Refunded = 4000
	check("matched")
	b.Part = "balance"
	check("mismatch")
	b.Part = "deposit"
	b.Amount = 5000
	check("mismatch")
	b.Amount = 5001
	b.Provider = "alfa_test"
	check("mismatch")
	require.Equal(t, "mismatch", compareLedger(o, []platform.LedgerEntry{a}).State)
}

func testSplitEvents(t *testing.T, ctx context.Context, s *Service, start, end time.Time) {
	t.Helper()
	_, err := s.DB.Exec(ctx, `INSERT INTO departments(id,bath_id,bath_name,bath_address,name,mode,base_guests,max_guests,schedule,tariffs) VALUES('sauna',1,'b','a','s','sauna',1,5,'{}','{}')`)
	require.NoError(t, err)
	for _, late := range []bool{false, true} {
		id := uuid.NewString()
		sel := visit()
		sel.StartsAt, sel.EndsAt = start, end
		q := Quote{Mode: "sauna", Deposit: 51, Amount: 101, Resources: []Resource{{ID: "whole"}}}
		_, err = s.DB.Exec(ctx, `INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,amount_kopecks,starts_at,ends_at,held_at,pay_until,expires_at)
 VALUES($1,'sauna','held','',$2,'',$3,'{}',$4,101,$5,$6,now(),now()+interval '10 minutes',now()+interval '11 minutes')`, id, id, bytesJSON(sel), bytesJSON(q), start, end)
		require.NoError(t, err)
		send := func(part string, amount int64, want string) string {
			t.Helper()
			pid := uuid.NewString()
			ev := platform.Event{ID: uuid.NewString(), Type: "payment.result", OccurredAt: time.Now(), Data: bytesJSON(platform.PaymentResult{Part: part, OrderID: id, PaymentID: pid, Amount: amount, Currency: "RUB", Outcome: "success"})}
			require.NoError(t, s.HandleEvent(ctx, ev))
			ev.ID = uuid.NewString()
			require.NoError(t, s.HandleEvent(ctx, ev))
			var status string
			require.NoError(t, s.DB.QueryRow(ctx, "SELECT status FROM payment_decisions WHERE payment_id=$1", pid).Scan(&status))
			require.Equal(t, want, status)
			return pid
		}
		send("balance", 50, "rejected")
		if !late {
			_, err = s.DB.Exec(ctx, `UPDATE orders SET buyer='{"name":"Иван","email":"test@example.test"}' WHERE id=$1`, id)
			require.NoError(t, err)
		}
		first := send("deposit", 51, "accepted")
		if !late {
			testDepositMail(t, ctx, s, id)
		}
		send("deposit", 51, "rejected")
		send("full", 101, "rejected")
		send("balance", 51, "rejected")
		token := capability(id, s.Config.TicketKey, "ticket")
		_, err = s.loadTicket(ctx, token)
		require.Error(t, err)
		if late {
			sel.StartsAt = time.Now().Add(-time.Minute)
			_, err = s.DB.Exec(ctx, "UPDATE orders SET starts_at=$2,selection=$3 WHERE id=$1", id, sel.StartsAt, bytesJSON(sel))
			require.NoError(t, err)
			send("balance", 50, "rejected")
		} else {
			send("balance", 50, "accepted")
			send("balance", 50, "rejected")
			_, err = s.loadTicket(ctx, token)
			require.NoError(t, err)
			_, err = s.DB.Exec(ctx, "UPDATE payment_decisions SET amount_kopecks=52 WHERE payment_id=$1", first)
			require.NoError(t, err)
		}
		_, err = s.loadTicket(ctx, token)
		require.Error(t, err)
	}
}

func testRefundRecovery(t *testing.T, ctx context.Context, s *Service, id string) {
	t.Helper()
	var pid string
	require.NoError(t, s.DB.QueryRow(ctx, "SELECT payment_id::text FROM payment_decisions WHERE order_id=$1", id).Scan(&pid))
	var phase atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a := platform.LedgerEntry{Order: id, ID: pid, Amount: 731, Part: "full", Currency: "RUB", Outcome: "success", Provider: "alfa_emulator", Status: "accepted"}
		switch phase.Load() {
		case 0:
			w.WriteHeader(503)
			return
		case 1:
			a.Amount = 730
		case 3:
			a.Target = 300
		case 4:
			a.Target = 300
			a.Refunded = 300
		}
		platform.JSON(w, 200, []platform.LedgerEntry{a})
	}))
	defer server.Close()
	s.Config.PaymentURL = server.URL
	_, err := s.DB.Exec(ctx, "UPDATE orders SET refunded_kopecks=300 WHERE id=$1", id)
	require.NoError(t, err)
	_, err = s.DB.Exec(ctx, `INSERT INTO test_refunds(id,order_id,actor_id,method,seat_indices,amount_kopecks,withheld_kopecks) VALUES($1,$2,$3,'web','{1}',300,0)`, uuid.NewString(), id, uuid.NewString())
	require.NoError(t, err)
	_, err = s.DB.Exec(ctx, "INSERT INTO refund_checks(order_id,expected) VALUES($1,300)", id)
	require.NoError(t, err)
	for i, want := range []string{"unavailable", "mismatch", "refund_not_received", "refund_pending", "done"} {
		phase.Store(int32(i))
		_, err = s.DB.Exec(ctx, "UPDATE refund_checks SET next_check=now() WHERE order_id=$1", id)
		require.NoError(t, err)
		require.NoError(t, s.checkRefunds(ctx))
		var state string
		var count int
		require.NoError(t, s.DB.QueryRow(ctx, `SELECT coalesce((SELECT last_state FROM refund_checks WHERE order_id=$1),'done'),
 (SELECT count(*) FROM outbox WHERE aggregate_id=$1::uuid::text AND payload->>'type'='booking.web_refund' AND payload->'data'->>'total_kopecks'='300')`, id).Scan(&state, &count))
		require.Equal(t, want, state)
		if i < 2 {
			require.Zero(t, count)
		} else {
			require.Equal(t, 1, count)
		}
		if i == 2 {
			require.NoError(t, s.saveRefundCheck(ctx, id, reconciliation{State: "refund_not_received", Expected: 300}))
			_, err = s.DB.Exec(ctx, "UPDATE outbox SET delivered_at=now() WHERE aggregate_id=$1", id)
			require.NoError(t, err)
		}
	}
}
