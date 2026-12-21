package integration

import (
	"context"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestFloorRates(t *testing.T) {
	s := newSuite(t)
	s.login()
	const dep = "b1-male-floor-1"
	const path = "/api/v1/admin/walkins/" + dep + "/sales"
	var status struct {
		Policy struct {
			Version  int
			Capacity int
			Child    int `json:"child_kopecks"`
			Full     int `json:"unit_kopecks"`
			Duration int `json:"duration_minutes"`
		}
	}
	s.call("GET", "/api/v1/walkins/"+dep, "", "", nil, 200, &status)
	require.Equal(t, 40, status.Policy.Capacity)
	require.Equal(t, 120, status.Policy.Duration)
	require.Equal(t, 60000, status.Policy.Child)
	require.Equal(t, 60000, status.Policy.Full)
	cashier := s.loginAtBath(1, "cashier")
	var shift shiftView
	s.call("POST", shifts, cashier, "", map[string]any{"bath_id": 1, "opening_kopecks": 0}, 201, &shift)
	sale := map[string]any{"version": status.Policy.Version, "shift_id": shift.ID, "guests": []map[string]int{{"age": 30, "count": 1}, {"age": 7, "count": 1}, {"age": 2, "count": 1}}, "test_tender": "cash", "expected_amount_kopecks": 90000}
	s.call("POST", path, cashier, "", sale, 409, nil)
	sale["expected_amount_kopecks"] = 120000
	sale["starts_at"] = s.now.Add(24 * time.Hour)
	s.call("POST", path, cashier, "", sale, 400, nil)
	delete(sale, "starts_at")
	var o staffOrderView
	s.call("POST", path, cashier, "", sale, 201, &o)
	require.Empty(t, o.Selection.ResourceIDs)
	require.Equal(t, 2*time.Hour, o.Selection.EndsAt.Sub(o.Selection.StartsAt))
	require.EqualValues(t, 120000, o.Amount)
	u, err := url.Parse(o.TicketURL)
	require.NoError(t, err)
	var ticket struct {
		Code string `json:"verification_code"`
	}
	s.call("GET", u.Path, "", "", nil, 200, &ticket)
	scan := map[string]any{"code": ticket.Code, "bath_id": 1, "action": "enter"}
	const visit = "/api/v1/admin/tickets/visit"
	s.call("POST", visit, cashier, "", scan, 200, nil)
	_, err = s.db.Exec(context.Background(), "UPDATE orders SET starts_at=statement_timestamp()-interval '121 minutes',ends_at=statement_timestamp()-interval '1 minute' WHERE id=$1", o.ID)
	require.NoError(t, err)
	scan["action"] = "exit"
	var v struct {
		Fee int64 `json:"overtime_kopecks"`
	}
	s.call("POST", visit, cashier, "", scan, 200, &v)
	require.EqualValues(t, 57000, v.Fee)
	pay := "/api/v1/admin/orders/" + o.ID + "/overtime"
	body := map[string]any{"shift_id": shift.ID, "test_tender": "card", "expected_amount_kopecks": v.Fee}
	s.call("POST", pay, cashier, "", body, 200, nil)
	s.call("POST", pay, cashier, "", body, 409, nil)
	s.call("GET", shifts+"/"+shift.ID, cashier, "", nil, 200, &shift)
	require.EqualValues(t, 120000, shift.CashSales)
	require.EqualValues(t, 57000, shift.CardOvertime)
	s.call("POST", shifts+"/"+shift.ID+"/close", cashier, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, nil)
}
