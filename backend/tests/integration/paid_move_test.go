package integration

import (
	"context"
	"net/url"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPaidMove(t *testing.T) {
	for _, mode := range []string{"session", "sauna", "cashier"} {
		t.Run(mode, func(t *testing.T) {
			s := newSuite(t)
			s.login()
			kind := mode
			if mode == "cashier" {
				kind = "session"
			}
			d := reviewDepartment(s, kind)
			admin := s.loginAtBath(int(d.BathID), "admin")
			source := s.find(d.ID, 1)
			target := source
			target.StartsAt = source.StartsAt.Add(24 * time.Hour)
			target.EndsAt = source.EndsAt.Add(24 * time.Hour)
			if kind == "session" {
				target.ResourceIDs = s.find(d.ID, 2).ResourceIDs[1:]
			}
			var original staffOrderView
			var web created
			if mode == "cashier" {
				cashier := s.loginAtBath(int(d.BathID), "cashier")
				var price quote
				s.call("POST", "/api/v1/quotes", "", "", source, 200, &price)
				var shift shiftView
				s.call("POST", shifts, cashier, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0}, 201, &shift)
				const base = "/api/v1/admin/cashier/holds"
				s.call("POST", base, cashier, "", map[string]any{"selection": source, "buyer": map[string]string{"name": "Иван", "phone": "+79000000043"}, "expected_amount_kopecks": price.Amount}, 201, &original)
				s.call("POST", base+"/"+original.ID+"/confirm", cashier, "", map[string]any{"version": original.Version, "test_tender": "cash", "shift_id": shift.ID, "expected_amount_kopecks": price.Amount}, 200, &original)
				s.call("GET", shifts+"/"+shift.ID, cashier, "", nil, 200, &shift)
				s.call("POST", shifts+"/"+shift.ID+"/close", cashier, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, nil)
			} else {
				web = s.create(source)
				held := s.hold(web)
				public := "/api/v1/orders/" + web.Order.ID
				var pay attempt
				s.call("POST", public+"/payments", web.Token, "", paymentBody(held, "success"), 202, &pay)
				s.waitAttempt(web, pay, "accepted")
				s.call("GET", public, web.Token, "", nil, 200, &original)
			}
			path := "/api/v1/admin/orders/" + original.ID
			old, err := url.Parse(original.TicketURL)
			require.NoError(t, err)
			require.NotEmpty(t, old.Path)
			var guest struct {
				Token string `json:"guest_token"`
			}
			if mode != "cashier" {
				s.call("GET", "/api/v1/orders/"+original.ID+"/guest-passes/0", web.Token, "", nil, 200, &guest)
				s.call("GET", "/api/v1/guest-pass", guest.Token, "", nil, 200, nil)
			}
			var ticket struct {
				Code string `json:"verification_code"`
			}
			s.call("GET", old.Path, "", "", nil, 200, &ticket)
			require.NotEmpty(t, ticket.Code)
			s.callBytes("GET", old.Path+"/pdf", "", "", nil, 200)
			placement := map[string]any{"resource_ids": target.ResourceIDs, "starts_at": target.StartsAt, "ends_at": target.EndsAt, "expected_amount_kopecks": original.Amount}
			move := map[string]any{"version": original.Version, "reason": "По просьбе гостя", "placement": placement}
			var preview struct {
				Allowed bool   `json:"manual_move_allowed"`
				Reason  string `json:"unavailable_reason"`
			}
			s.call("POST", path+"/reschedule-preview", admin, "", map[string]any{"version": original.Version, "resource_ids": target.ResourceIDs, "starts_at": target.StartsAt, "ends_at": target.EndsAt}, 200, &preview)
			require.True(t, preview.Allowed, preview.Reason)
			s.call("POST", path+"/cancel", admin, "", map[string]any{"version": original.Version, "reason": "Проверка"}, 409, nil)
			block := s.create(target)
			s.hold(block)
			s.call("POST", path+"/reschedule", admin, "", move, 409, nil)
			s.call("GET", old.Path, "", "", nil, 200, nil)
			check := func(expected selection) {
				var count int
				require.NoError(t, s.db.QueryRow(context.Background(), "SELECT count(*) FROM allocations WHERE order_id=$1 AND active AND resource_id=$2 AND lower(span)=$3", original.ID, expected.ResourceIDs[0], expected.StartsAt).Scan(&count))
				require.Equal(t, 1, count)
			}
			check(source)
			s.release(block)
			if mode == "sauna" {
				placement["ends_at"] = target.EndsAt.Add(time.Hour)
				placement["expected_amount_kopecks"] = original.Amount * 2
				s.call("POST", path+"/reschedule", admin, "", move, 409, nil)
				check(source)
				placement["ends_at"] = target.EndsAt
				placement["expected_amount_kopecks"] = original.Amount
			}
			var updated staffOrderView
			key := uuid.NewString()
			s.call("POST", path+"/reschedule", admin, key, move, 200, &updated)
			s.call("POST", path+"/reschedule", admin, key, move, 200, &updated)
			s.call("POST", path+"/reschedule", admin, "", move, 409, nil)
			require.Equal(t, original.Amount, updated.Amount)
			require.Equal(t, original.Version+1, updated.Version)
			require.Equal(t, original.Confirmed, updated.Confirmed)
			require.NotEqual(t, original.TicketURL, updated.TicketURL)
			check(target)
			s.call("GET", old.Path, "", "", nil, 404, nil)
			fresh, err := url.Parse(updated.TicketURL)
			require.NoError(t, err)
			s.call("GET", fresh.Path, "", "", nil, 200, nil)
			var detail staffOrderView
			s.call("GET", path, admin, "", nil, 200, &detail)
			require.Equal(t, updated.TicketURL, detail.TicketURL)
			s.call("GET", old.Path+"/pdf", "", "", nil, 404, nil)
			s.call("POST", "/api/v1/admin/tickets/verify", admin, "", map[string]string{"code": ticket.Code}, 404, nil)
			if mode != "cashier" {
				s.call("GET", "/api/v1/guest-pass", guest.Token, "", nil, 404, nil)
				current := s.read(web)
				require.Equal(t, updated.TicketURL, current.TicketURL)
				require.True(t, current.Selection.StartsAt.Equal(target.StartsAt))
				require.Equal(t, target.ResourceIDs, current.Selection.ResourceIDs)
				var refund struct {
					Base int64 `json:"base_kopecks"`
				}
				s.call("POST", path+"/refund-preview", admin, "", map[string]any{"version": updated.Version}, 200, &refund)
				require.Equal(t, original.Amount, refund.Base)
			}
			var n int
			require.NoError(t, s.db.QueryRow(context.Background(), "SELECT count(*) FROM order_history WHERE order_id=$1 AND action='order.staff_rescheduled' AND actor_id IS NOT NULL", original.ID).Scan(&n))
			require.Equal(t, 1, n)
			free := s.create(source)
			s.hold(free)
			s.release(free)
		})
	}
}
