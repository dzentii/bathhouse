package platform

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/require"
)

func TestEventRetryAfterDatabaseOutage(t *testing.T) {
	calls := 0
	var delays []time.Duration
	err := handleWithRetry(t.Context(), Event{ID: "first"}, func(_ context.Context, e Event) error {
		require.Equal(t, "first", e.ID)
		calls++
		if calls <= 10 {
			return fmt.Errorf("transaction: %w", &pgconn.PgError{Code: "57P03"})
		}
		return nil
	}, func(_ context.Context, d time.Duration) { delays = append(delays, d) })
	require.NoError(t, err)
	require.Equal(t, 11, calls)
	require.Len(t, delays, 10)
	require.Equal(t, 10*time.Second, delays[9])
}

func TestEventRetryRejectsPermanentFailure(t *testing.T) {
	calls := 0
	bad := errors.New("invalid data")
	err := handleWithRetry(t.Context(), Event{}, func(context.Context, Event) error {
		calls++
		if calls == 4 {
			return &pgconn.PgError{Code: "08006"}
		}
		return bad
	}, func(context.Context, time.Duration) {})
	require.ErrorIs(t, err, bad)
	require.Equal(t, 6, calls)
}

func TestEventRetryStopsDuringOutage(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	calls := 0
	err := handleWithRetry(ctx, Event{}, func(context.Context, Event) error { calls++; return context.DeadlineExceeded }, func(context.Context, time.Duration) { cancel() })
	require.ErrorIs(t, err, context.Canceled)
	require.Equal(t, 1, calls)
}

func TestEventEnvelope(t *testing.T) {
	e := Event{ID: uuid.NewString(), Type: "payment.result", Version: 1, AggregateID: uuid.NewString(), OccurredAt: time.Now(), Data: json.RawMessage(`{}`)}
	b, err := json.Marshal(e)
	require.NoError(t, err)
	_, err = DecodeEvent(b)
	require.NoError(t, err)
	for _, breakEvent := range []func(*Event){
		func(v *Event) { v.Version++ }, func(v *Event) { v.OccurredAt = time.Time{} }, func(v *Event) { v.AggregateID = "" },
		func(v *Event) { v.Data = json.RawMessage("null") }, func(v *Event) { v.Data = json.RawMessage("[]") },
	} {
		bad := e
		breakEvent(&bad)
		b, err = json.Marshal(bad)
		require.NoError(t, err)
		_, err = DecodeEvent(b)
		require.Error(t, err)
	}
}
