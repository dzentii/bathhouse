package integration

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestMoveAdjustments(t *testing.T) {
	for _, tc := range []struct{ method, mode, rate string }{
		{"cash", "session", "adult_kopecks"},
		{"card", "session", "adult_kopecks"},
		{"card", "sauna", "hourly_kopecks"},
	} {
		method := tc.method
		t.Run(tc.mode+"/"+method, func(t *testing.T) {
			s := newSuite(t)
			s.login()
			d := reviewDepartment(s, tc.mode)
			actor := s.loginAtBath(int(d.BathID), "admin")
			source := s.find(d.ID, 1)
			source.StartsAt = source.StartsAt.Add(48 * time.Hour)
			source.EndsAt = source.EndsAt.Add(48 * time.Hour)
			open := func(number int) shiftView {
				var shift shiftView
				s.call("POST", shifts, actor, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0, "register_number": number}, 201, &shift)
				return shift
			}
			closeShift := func(shift shiftView) {
				s.call("GET", shifts+"/"+shift.ID, actor, "", nil, 200, &shift)
				s.call("POST", shifts+"/"+shift.ID+"/close", actor, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, nil)
			}
			first := open(1)
			const base = "/api/v1/admin/cashier/holds"
			var o staffOrderView
			s.call("POST", base, actor, "", map[string]any{"selection": source, "buyer": map[string]string{"name": "Иван", "phone": "+79000000043"}, "expected_amount_kopecks": 100000}, 201, &o)
			s.call("POST", base+"/"+o.ID+"/confirm", actor, "", map[string]any{"version": o.Version, "test_tender": method, "shift_id": first.ID, "expected_amount_kopecks": 100000}, 200, &o)
			closeShift(first)
			current := open(2)
			path := "/api/v1/admin/orders/" + o.ID
			move := func(day int, price int64, insufficient bool) {
				t.Helper()
				var cfg map[string]any
				s.call("GET", "/api/v1/departments/"+d.ID+"/booking-config", "", "", nil, 200, &cfg)
				tariffs := cfg["tariffs"].(map[string]any)
				tariffs["rules"].([]any)[0].(map[string]any)[tc.rate] = price
				s.call("PUT", "/api/v1/admin/tariffs/"+d.ID, s.admin, "", map[string]any{"version": cfg["tariff_version"], "tariffs": tariffs}, 200, nil)
				start := source.StartsAt.AddDate(0, 0, day)
				end := source.EndsAt.AddDate(0, 0, day)
				var preview struct {
					Allowed    bool  `json:"manual_move_allowed"`
					Difference int64 `json:"price_difference_kopecks"`
				}
				s.call("POST", path+"/reschedule-preview", actor, "", map[string]any{"version": o.Version, "resource_ids": source.ResourceIDs, "starts_at": start, "ends_at": end}, 200, &preview)
				require.True(t, preview.Allowed)
				diff := price - o.Amount
				require.Equal(t, diff, preview.Difference)
				placement := map[string]any{"resource_ids": source.ResourceIDs, "starts_at": start, "ends_at": end, "expected_amount_kopecks": price}
				body := map[string]any{"version": o.Version, "reason": "Выбрано другое время", "placement": placement}
				post := func(code int) { s.call("POST", path+"/reschedule", actor, "", body, code, nil) }
				post(409)
				payment := map[string]any{"shift_id": first.ID, "difference_kopecks": diff, "test_tender": method}
				placement["settlement"] = payment
				post(409)
				payment["shift_id"] = current.ID
				payment["test_tender"] = map[string]string{"card": "cash", "cash": "card"}[method]
				post(409)
				payment["test_tender"] = method
				payment["difference_kopecks"] = diff + 1
				post(409)
				payment["difference_kopecks"] = diff
				if insufficient {
					post(409)
					var check staffOrderView
					s.call("GET", path, actor, "", nil, 200, &check)
					require.Equal(t, o.Version, check.Version)
					require.Equal(t, o.TicketURL, check.TicketURL)
					return
				}
				old := o.TicketURL
				key := uuid.NewString()
				s.call("POST", path+"/reschedule", actor, key, body, 200, &o)
				s.call("POST", path+"/reschedule", actor, key, body, 200, nil)
				post(409)
				require.Equal(t, price, o.Amount)
				require.NotEqual(t, old, o.TicketURL)
			}
			if method == "cash" {
				move(1, 90000, true)
			}
			move(1, 130000, false)
			move(2, 110000, false)
			s.call("GET", shifts+"/"+first.ID, actor, "", nil, 200, &first)
			require.EqualValues(t, 100000, first.Expected+first.Card)
			s.call("GET", shifts+"/"+current.ID, actor, "", nil, 200, &current)
			require.EqualValues(t, 10000, current.Expected+current.Card)
			require.EqualValues(t, 2, current.Count)
			var list struct {
				Items []struct {
					Kind   string
					Amount int64 `json:"amount_kopecks"`
				}
			}
			s.call("GET", shifts+"/"+current.ID+"/sales", actor, "", nil, 200, &list)
			require.Len(t, list.Items, 2)
			require.Equal(t, "move_charge", list.Items[0].Kind)
			require.EqualValues(t, -20000, list.Items[1].Amount)
			var refund struct {
				Base int64 `json:"base_kopecks"`
			}
			s.call("POST", path+"/refund-preview", actor, "", map[string]any{"version": o.Version}, 200, &refund)
			require.EqualValues(t, 110000, refund.Base)
			zone, _ := time.LoadLocation("Asia/Yekaterinburg")
			date := s.now.In(zone).Format(time.DateOnly)
			var report struct {
				Performance struct {
					Movements []struct {
						Register int    `json:"register_number"`
						Shift    string `json:"shift_id"`
					}
					Turnover struct {
						Net    int64 `json:"net_kopecks"`
						Gross  int64 `json:"gross_kopecks"`
						Refund int64 `json:"refunded_kopecks"`
					}
				}
			}
			s.call("GET", fmt.Sprintf("/api/v1/admin/reports/period?from=%s&to=%s&department_id=%s", date, date, d.ID), s.admin, "", nil, 200, &report)
			numbers := map[string]int{}
			for _, line := range report.Performance.Movements {
				numbers[line.Shift] = line.Register
			}
			require.Equal(t, map[string]int{first.ID: 1, current.ID: 2}, numbers)
			export := s.callBytes("GET", fmt.Sprintf("/api/v1/admin/reports/accounting.csv?from=%s&to=%s&department_id=%s", date, date, d.ID), s.admin, "", nil, 200)
			require.Contains(t, string(export), ";1;ticket:")
			require.Contains(t, string(export), ";2;move_refund:")
			require.EqualValues(t, 130000, report.Performance.Turnover.Gross)
			require.EqualValues(t, 20000, report.Performance.Turnover.Refund)
			require.EqualValues(t, 110000, report.Performance.Turnover.Net)
			var register struct {
				Total int64 `json:"refund_kopecks"`
				Items []struct {
					Reason string
					Method string
					Shift  string `json:"shift_id"`
				}
			}
			s.call("GET", fmt.Sprintf("/api/v1/admin/reports/refunds?from=%s&to=%s&order_id=%s", date, date, o.ID), s.admin, "", nil, 200, &register)
			require.Equal(t, report.Performance.Turnover.Refund, register.Total)
			require.Len(t, register.Items, 1)
			require.Equal(t, "move_refund", register.Items[0].Reason)
			require.Equal(t, method, register.Items[0].Method)
			require.Equal(t, current.ID, register.Items[0].Shift)
			closeShift(current)
		})
	}
}
