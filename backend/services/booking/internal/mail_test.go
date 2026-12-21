package booking

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestOptionalBuyerEmail(t *testing.T) {
	for _, raw := range []string{"", " ", " guest+visit@example.test "} {
		b, err := normalizeBuyer(Buyer{Name: "Иван", Phone: "+79000000011", Email: raw})
		require.NoError(t, err)
		if len(raw) > 1 {
			require.Equal(t, "guest+visit@example.test", b.Email)
		} else {
			require.Empty(t, b.Email)
		}
	}
	for _, raw := range []string{"ivan@", "name@host", "a..b@host.ru", "a@invalid-.ru", "ivan@example.test\r\nBcc: other@example.test", "Иван <ivan@example.test>"} {
		_, err := normalizeBuyer(Buyer{Name: "Иван", Phone: "+79000000011", Email: raw})
		require.Error(t, err)
	}
}

func testDepositMail(t *testing.T, ctx context.Context, s *Service, id string) {
	t.Helper()
	var sent int
	send := func(_ context.Context, to string, data []byte) error {
		sent++
		require.Equal(t, "test@example.test", to)
		require.NotContains(t, string(data), "application/pdf")
		if sent == 1 {
			return errors.New("temporary failure")
		}
		return nil
	}
	require.NoError(t, s.processMail(ctx, send))
	var state string
	var attempts int
	var delayed bool
	require.NoError(t, s.DB.QueryRow(ctx, "SELECT state,attempts,next_try>now() FROM order_mail WHERE order_id=$1", id).Scan(&state, &attempts, &delayed))
	require.True(t, delayed)
	require.Equal(t, "pending", state)
	require.Equal(t, 1, attempts)
	_, err := s.DB.Exec(ctx, "UPDATE order_mail SET next_try=now() WHERE order_id=$1", id)
	require.NoError(t, err)
	require.NoError(t, s.processMail(ctx, send))
	require.NoError(t, s.DB.QueryRow(ctx, "SELECT state,attempts FROM order_mail WHERE order_id=$1", id).Scan(&state, &attempts))
	require.Equal(t, "sent", state)
	require.Equal(t, 2, attempts)
}
