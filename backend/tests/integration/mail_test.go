package integration

import (
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// Set BANYA_TEST_MAILPIT=1 when running against compose.mailpit.yaml.
func watchMail(t *testing.T, s *suite, id, visitorToken, staffToken string) func(string) {
	t.Helper()
	count := 0
	path := "/api/v1/admin/orders/" + id + "/mail"
	wait := func(kind string) {
		t.Helper()
		count++
		require.Eventually(t, func() bool {
			code, b, err := s.raw("GET", path, staffToken, "", nil)
			var journal struct {
				Enabled bool
				Items   []struct{ Kind, State string }
			}
			return err == nil && code == 200 && json.Unmarshal(b, &journal) == nil && journal.Enabled && len(journal.Items) == count && journal.Items[0].Kind == kind && journal.Items[0].State == "sent"
		}, 10*time.Second, 400*time.Millisecond, kind)
	}
	return func(kind string) {
		t.Helper()
		if os.Getenv("BANYA_TEST_MAILPIT") != "1" {
			return
		}
		wait(kind)
		if kind == "ticket" || kind == "balance" {
			target, token := path, staffToken
			if visitorToken != "" {
				var list struct {
					Items []struct {
						CanSend bool `json:"can_email_ticket"`
					}
				}
				s.call("GET", "/api/v1/cabinet/tickets?order_id="+id, visitorToken, "", nil, 200, &list)
				require.Len(t, list.Items, 1)
				require.True(t, list.Items[0].CanSend)
				target, token = "/api/v1/cabinet/orders/"+id+"/mail", visitorToken
			}
			key := uuid.NewString()
			for range 2 {
				s.call("POST", target, token, key, map[string]any{}, 202, nil)
			}
			s.call("POST", path, s.admin, "", map[string]any{}, 409, nil)
			wait("resend")
		}
		if kind == "refund" {
			s.call("POST", path, s.admin, "", map[string]any{}, 409, nil)
		}
	}
}
