package integration

import (
	"context"
	"net/url"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestWebMoveRefund(t *testing.T) {
	for _, mode := range []string{"session", "sauna"} {
		t.Run(mode, func(t *testing.T) {
			visitor := visitorSuite(t)
			s := visitor.suite
			s.login()
			d := reviewDepartment(s, mode)
			rate := "adult_kopecks"
			if mode == "sauna" {
				setDeposit(s, d.ID, 50)
				rate = "hourly_kopecks"
			}
			source := s.find(d.ID, 1)
			source.StartsAt = source.StartsAt.Add(48 * time.Hour)
			source.EndsAt = source.EndsAt.Add(48 * time.Hour)
			phone := testPhone()
			token := visitor.register(phone, uuid.NewString())["token"].(string)
			var c created
			s.call("POST", "/api/v1/cabinet/orders", token, "", map[string]any{"selection": source, "buyer": map[string]string{"name": "Посетитель", "phone": phone, "email": "visitor+" + uuid.NewString() + "@example.test"}}, 201, &c)
			c.Token = token
			h := s.hold(c)
			initial := h.Order.Amount
			original := initial
			id := c.Order.ID
			public := "/api/v1/orders/" + id
			path := "/api/v1/admin/orders/" + id
			mail := watchMail(t, s, id, token, s.admin)
			pay := func(part string, amount int64) {
				body := paymentBody(h, "success")
				body["part"], body["amount_kopecks"] = part, amount
				var a attempt
				s.call("POST", public+"/payments", c.Token, "", body, 202, &a)
				s.waitAttempt(c, a, "accepted")
			}
			if mode == "sauna" {
				pay("deposit", original/2)
				mail("deposit")
				pay("balance", original/2)
				mail("balance")
			} else {
				pay("full", original)
				mail("ticket")
			}
			var o staffOrderView
			s.call("GET", path, s.admin, "", nil, 200, &o)
			for i, price := range []int64{120000, 80000, 40000} {
				var cfg map[string]any
				s.call("GET", "/api/v1/departments/"+d.ID+"/booking-config", "", "", nil, 200, &cfg)
				tariffs := cfg["tariffs"].(map[string]any)
				tariffs["rules"].([]any)[0].(map[string]any)[rate] = price
				s.call("PUT", "/api/v1/admin/tariffs/"+d.ID, s.admin, "", map[string]any{"version": cfg["tariff_version"], "tariffs": tariffs}, 200, nil)
				start, end := source.StartsAt.AddDate(0, 0, i+1), source.EndsAt.AddDate(0, 0, i+1)
				diff := price - o.Amount
				var preview struct {
					Allowed bool `json:"manual_move_allowed"`
				}
				s.call("POST", path+"/reschedule-preview", s.admin, "", map[string]any{"version": o.Version, "resource_ids": source.ResourceIDs, "starts_at": start, "ends_at": end}, 200, &preview)
				require.True(t, preview.Allowed)
				placement := map[string]any{"resource_ids": source.ResourceIDs, "starts_at": start, "ends_at": end, "expected_amount_kopecks": price}
				body := map[string]any{"version": o.Version, "reason": "По просьбе гостя", "placement": placement}
				post := func(code int) { s.call("POST", path+"/reschedule", s.admin, "", body, code, nil) }
				post(409)
				payment := map[string]any{"test_tender": "web", "difference_kopecks": diff - 1}
				placement["settlement"] = payment
				post(409)
				payment["difference_kopecks"] = diff
				if diff > 0 {
					payment["test_tender"] = "cash"
					post(409)
					payment["test_tender"] = "web"
					old := o.TicketURL
					offer := func() string {
						body["version"] = o.Version
						var proposed struct {
							Pending struct {
								Hash   string `json:"price_hash"`
								Amount int64  `json:"difference_kopecks"`
							} `json:"pending_move"`
						}
						key := uuid.NewString()
						s.call("POST", path+"/reschedule", s.admin, key, body, 200, &proposed)
						s.call("POST", path+"/reschedule", s.admin, key, body, 200, nil)
						post(409)
						require.Equal(t, diff, proposed.Pending.Amount)
						require.NotEmpty(t, proposed.Pending.Hash)
						s.call("GET", path, s.admin, "", nil, 200, &o)
						require.Equal(t, old, o.TicketURL)
						require.Equal(t, initial, o.Amount)
						var page struct {
							Items []struct {
								Amount  int64    `json:"move_due_kopecks"`
								Actions []string `json:"actions"`
							} `json:"items"`
						}
						s.call("GET", "/api/v1/cabinet/orders?order_id="+id, token, "", nil, 200, &page)
						require.Len(t, page.Items, 1)
						require.Contains(t, page.Items[0].Actions, "pay_move")
						require.Equal(t, diff, page.Items[0].Amount)
						return proposed.Pending.Hash
					}
					attemptBody := map[string]any{"currency": "RUB", "amount_kopecks": diff, "part": "move", "outcome": "success", "price_hash": offer()}
					var a attempt
					_, err := s.db.Exec(context.Background(), "UPDATE cashier_picks SET expires_at=now()-interval '1 second' WHERE move_order=$1", id)
					require.NoError(t, err)
					s.call("POST", public+"/payments", token, "", attemptBody, 409, nil)
					stale := attemptBody["price_hash"]
					fresh := offer()
					require.NotEqual(t, stale, fresh)
					s.call("POST", public+"/payments", token, "", attemptBody, 409, nil)
					attemptBody["price_hash"], attemptBody["outcome"] = fresh, "declined"
					s.call("POST", public+"/payments", token, "", attemptBody, 202, &a)
					s.waitAttempt(c, a, "declined")
					require.Equal(t, old, s.read(c).TicketURL)
					attemptBody["price_hash"], attemptBody["outcome"] = offer(), "success"
					key := uuid.NewString()
					s.call("POST", public+"/payments", token, key, attemptBody, 202, &a)
					s.waitAttempt(c, a, "accepted")
					s.call("POST", public+"/payments", token, key, attemptBody, 200, nil)
					s.call("POST", public+"/payments", token, "", attemptBody, 409, nil)
					s.call("GET", path, s.admin, "", nil, 200, &o)
					require.NotEqual(t, old, o.TicketURL)
					require.True(t, o.Selection.StartsAt.Equal(start))
					require.Equal(t, price, o.Amount)
					original += diff
					mail("move")
					continue
				}
				old, err := url.Parse(o.TicketURL)
				require.NoError(t, err)
				key := uuid.NewString()
				s.call("POST", path+"/reschedule", s.admin, key, body, 200, &o)
				s.call("POST", path+"/reschedule", s.admin, key, body, 200, nil)
				post(409)
				s.call("GET", old.Path, "", "", nil, 404, nil)
				var current struct {
					Credit int64  `json:"move_refund_kopecks"`
					Ticket string `json:"ticket_url"`
				}
				s.call("GET", public, c.Token, "", nil, 200, &current)
				require.Equal(t, original-price, current.Credit)
				require.NotEmpty(t, current.Ticket)
				ticket, err := url.Parse(current.Ticket)
				require.NoError(t, err)
				s.call("GET", ticket.Path, "", "", nil, 200, nil)
				var view settlementView
				s.call("GET", path+"/settlement", s.admin, "", nil, 200, &view)
				require.Equal(t, "mock", view.Reconciliation.State)
				require.Equal(t, original, view.Recorded)
				require.Equal(t, price, o.Amount)
				mail("move")
			}
			in := map[string]any{"version": o.Version, "expected_amount_kopecks": o.Amount}
			s.call("POST", path+"/refund", s.admin, "", in, 200, nil)
			s.call("POST", path+"/refund", s.admin, "", in, 409, nil)
			mail("refund")
			var check struct {
				Net            int64 `json:"net_kopecks"`
				Refunded       int64 `json:"refunded_kopecks"`
				Reconciliation struct {
					Expected int64 `json:"refund_kopecks"`
					State    string
				}
			}
			s.call("GET", path+"/settlement", s.admin, "", nil, 200, &check)
			require.Equal(t, original, check.Refunded)
			require.Zero(t, check.Net)
			require.Equal(t, original, check.Reconciliation.Expected)
			require.Equal(t, "mock", check.Reconciliation.State)
			for _, tab := range []string{"payments", "refunds"} {
				var events struct {
					Items []struct {
						Kind   string
						Amount int64 `json:"amount_kopecks"`
					}
				}
				s.call("GET", "/api/v1/cabinet/"+tab+"?order_id="+id, token, "", nil, 200, &events)
				var total int64
				kinds := map[string]int64{}
				for _, event := range events.Items {
					total += event.Amount
					kinds[event.Kind] += event.Amount
				}
				require.Equal(t, original, total, tab)
				if tab == "refunds" {
					require.Equal(t, original-o.Amount, kinds["move_refund"])
					require.Equal(t, o.Amount, kinds["refund"])
				} else if mode == "sauna" {
					require.Equal(t, initial/2, kinds["deposit"])
					require.Equal(t, initial/2, kinds["balance"])
				}
			}
			zone, err := time.LoadLocation("Asia/Yekaterinburg")
			require.NoError(t, err)
			day := s.now.In(zone).Format(time.DateOnly)
			var register struct {
				Count int
				Total int64 `json:"refund_kopecks"`
				Items []struct {
					Reason string
					Seats  []int `json:"seat_indices"`
				}
			}
			s.call("GET", "/api/v1/admin/reports/refunds?from="+day+"&to="+day+"&order_id="+id+"&offset=1&limit=2", s.admin, "", nil, 200, &register)
			require.Equal(t, 3, register.Count)
			require.Equal(t, original, register.Total)
			require.Len(t, register.Items, 2)
			for _, line := range register.Items {
				require.Equal(t, "move_refund", line.Reason)
				require.Empty(t, line.Seats)
			}
			var credit int64
			require.NoError(t, s.db.QueryRow(context.Background(), "SELECT -sum(difference) FROM move_adjustments WHERE order_id=$1 AND difference<0", id).Scan(&credit))
			require.Equal(t, original-o.Amount, credit)
		})
	}
}
