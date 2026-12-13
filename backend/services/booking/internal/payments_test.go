package booking

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestLatestPaymentAttempts(t *testing.T) {
	orderID := uuid.NewString()
	for _, tt := range []struct {
		name        string
		status      int
		body        string
		unavailable bool
	}{
		{name: "upstream unavailable", status: 503, body: `{"items":{}}`, unavailable: true},
		{name: "malformed response", status: 200, body: "invalid upstream response", unavailable: true},
		{name: "missing attempts", status: 200, body: `{}`, unavailable: true},
		{name: "unexpected order", status: 200, body: `{"items":{"unrequested":{}}}`, unavailable: true},
		{name: "invalid payment ID", status: 200, body: `{"items":{"` + orderID + `":{"order_id":"` + orderID + `","id":"invalid","status":"pending"}}}`, unavailable: true},
		{name: "no attempts", status: 200, body: `{"items":{}}`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/internal/order-payment-summaries" || r.Header.Get("X-Internal-Key") != "unit-internal-key" {
					t.Error("unexpected internal request")
				}
				w.WriteHeader(tt.status)
				_, _ = io.WriteString(w, tt.body)
			}))
			defer server.Close()
			s := Service{Config: platform.Config{PaymentURL: server.URL, InternalKey: "unit-internal-key"}}
			attempts := s.latestPaymentAttempts(context.Background(), []string{orderID})
			if tt.unavailable {
				require.Nil(t, attempts)
			} else {
				require.NotNil(t, attempts)
				require.Empty(t, attempts)
			}
		})
	}
}

func TestLatestPaymentAttemptsTimesOutReadingBody(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		_, _ = io.WriteString(w, `{"items":`)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer server.Close()

	s := Service{Config: platform.Config{PaymentURL: server.URL}}
	start := time.Now()
	require.Nil(t, s.latestPaymentAttempts(context.Background(), []string{uuid.NewString()}))
	require.Less(t, time.Since(start), 4*time.Second)
}
