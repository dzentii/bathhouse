package emulator

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"banya.local/backend/internal/acquiring"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestCheckout(t *testing.T) {
	ctx := context.Background()
	a := acquiring.Account{User: "local-test", Mode: "alfa_emulator", Password: uuid.NewString(), Secret: uuid.NewString(), Organization: "Баня №1", Return: "http://127.0.0.1:14291/"}
	accounts := acquiring.Accounts{1: a}
	for _, tc := range []struct {
		card, fault string
		status      int
	}{
		{"approve", "duplicate", 2}, {"cancel", "", 3}, {"decline", "", 6}, {"approve", "reorder", 2}, {"approve", "no_callback", 2}, {"expire", "", 6},
	} {
		t.Run(tc.card+tc.fault, func(t *testing.T) {
			var hits atomic.Int32
			callback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !acquiring.Verify(r.URL.Query(), a.Secret) {
					w.WriteHeader(403)
					return
				}
				if hits.Add(1) == 1 {
					w.WriteHeader(503)
				}
			}))
			defer callback.Close()
			path := t.TempDir() + "/state"
			s, err := New(accounts, path, callback.URL, tc.fault)
			require.NoError(t, err)
			server := httptest.NewServer(s)
			defer server.Close()
			c := a.Client()
			c.Origin = server.URL
			req := acquiring.Request{Number: strings.ReplaceAll(uuid.NewString(), "-", ""), Amount: 1099, Deadline: time.Now().Add(time.Minute)}
			reg, err := c.Register(ctx, req)
			require.NoError(t, err)
			u, err := url.Parse(reg.FormURL)
			require.NoError(t, err)
			w := httptest.NewRecorder()
			s.ServeHTTP(w, httptest.NewRequest("GET", u.Path, nil))
			require.Contains(t, w.Body.String(), "ТЕСТОВЫЙ РЕЖИМ")
			require.Contains(t, w.Body.String(), "10,99")
			require.Contains(t, w.Body.String(), "</html>")
			post := func(card string) int {
				r := httptest.NewRequest("POST", u.Path, strings.NewReader("card="+card))
				r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
				r.Header.Set("Origin", acquiring.PublicOrigin)
				w := httptest.NewRecorder()
				s.ServeHTTP(w, r)
				return w.Code
			}
			require.Equal(t, 400, post("other"))
			if tc.card == "expire" {
				s.orders[reg.OrderID].Deadline = time.Now().Add(-time.Second)
			}
			require.Equal(t, 303, post(tc.card))
			require.Equal(t, 303, post("approve"))
			st, err := c.Status(ctx, reg.OrderID)
			require.NoError(t, err)
			require.Equal(t, tc.status, *st.State)
			restarted, err := New(accounts, path, callback.URL, tc.fault)
			require.NoError(t, err)
			o := restarted.orders[reg.OrderID]
			require.Equal(t, tc.status, o.State)
			if tc.fault == "no_callback" {
				require.Empty(t, o.Notifications)
				return
			}
			restarted.deliver(ctx)
			require.Equal(t, 1, o.Notifications[0].Tries)
			o.Notifications[0].Next = time.Now()
			restarted.deliver(ctx)
			if tc.fault == "duplicate" || tc.fault == "reorder" {
				require.Len(t, o.Notifications, 1)
				o.Notifications[0].Next = time.Now()
				restarted.deliver(ctx)
				require.Equal(t, int32(3), hits.Load())
			}
			require.Empty(t, o.Notifications)
			if tc.status == 2 {
				require.Error(t, c.Refund(ctx, reg.OrderID, 1100, "tooMuch"))
				require.NoError(t, c.Reverse(ctx, reg.OrderID))
				st, err = c.Status(ctx, reg.OrderID)
				require.NoError(t, err)
				require.Equal(t, 3, *st.State)
			}
		})
	}
}
