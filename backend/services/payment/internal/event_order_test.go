package payment

import (
	"encoding/json"
	"testing"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestDecisionAndRefundOrder(t *testing.T) {
	ctx := t.Context()
	s := Service{DB: paymentTestPool(t)}
	id, order := uuid.NewString(), uuid.NewString()
	event := func(typ string, v any) platform.Event {
		data, err := json.Marshal(v)
		require.NoError(t, err)
		return platform.Event{ID: uuid.NewString(), Type: typ, AggregateID: order, Data: data}
	}
	decision := func(status string) platform.Event {
		return event("booking.payment_processed", platform.PaymentProcessed{OrderID: order, PaymentID: id, Status: status})
	}
	refund := func(total int64) platform.Event {
		return event("booking.web_refund", platform.WebRefund{OrderID: order, PaymentID: id, Total: total})
	}
	accepted := decision("accepted")
	require.Error(t, s.HandleEvent(ctx, accepted))
	require.Error(t, s.HandleEvent(ctx, refund(300)))
	_, err := s.DB.Exec(ctx, `INSERT INTO attempts(id,order_id,idempotency_hash,request_hash,amount_kopecks,currency,outcome,status,provider,bath_id,merchant,deadline)
 VALUES($1,$2,'test','test',1000,'RUB','unknown','pending','alfa_emulator',1,'local',now())`, id, order)
	require.NoError(t, err)
	require.Error(t, s.HandleEvent(ctx, accepted))
	require.Error(t, s.HandleEvent(ctx, refund(300)))
	_, err = s.DB.Exec(ctx, "UPDATE attempts SET outcome='success' WHERE id=$1", id)
	require.NoError(t, err)
	require.Error(t, s.HandleEvent(ctx, decision("declined")))
	bad := decision("accepted")
	bad.AggregateID = uuid.NewString()
	require.Error(t, s.HandleEvent(ctx, bad))
	require.Error(t, s.HandleEvent(ctx, refund(1001)))
	// Refund notification may overtake the acceptance decision on Kafka.
	for _, e := range []platform.Event{refund(300), accepted, accepted, decision("accepted"), refund(200)} {
		require.NoError(t, s.HandleEvent(ctx, e))
	}
	require.Error(t, s.HandleEvent(ctx, decision("rejected")))
	done := make(chan error, 4)
	for _, n := range []int64{800, 400, 700, 800} {
		e := refund(n)
		go func() { done <- s.HandleEvent(ctx, e) }()
	}
	for range 4 {
		require.NoError(t, <-done)
	}
	var status string
	var target int64
	var receipts int
	require.NoError(t, s.DB.QueryRow(ctx, `SELECT status,refund_target,(SELECT count(*) FROM inbox) FROM attempts WHERE id=$1`, id).Scan(&status, &target, &receipts))
	require.Equal(t, "accepted", status)
	require.EqualValues(t, 800, target)
	require.Equal(t, 2, receipts)
}
