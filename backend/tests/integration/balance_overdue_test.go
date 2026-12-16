package integration

import (
	"fmt"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestSaunaBalanceDeadline(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "sauna")
	setDeposit(s, d.ID, 50)
	c := s.create(s.find(d.ID, 1))
	h := s.hold(c)
	dep := h.Order.Quote.Deposit
	require.Positive(t, dep)
	body := paymentBody(h, "success")
	body["part"], body["amount_kopecks"] = "deposit", dep
	path := "/api/v1/orders/" + c.Order.ID + "/payments"
	var a attempt
	s.call("POST", path, c.Token, "", body, 202, &a)
	s.waitAttempt(c, a, "accepted")

	check := func(expected int) {
		t.Helper()
		var summary struct {
			Items []struct {
				Due     int  `json:"balance_due"`
				Overdue *int `json:"balance_overdue"`
			}
		}
		s.call("GET", fmt.Sprintf("/api/v1/admin/operations?bath_id=%d", d.BathID), s.admin, "", nil, 200, &summary)
		require.Len(t, summary.Items, 1)
		require.Equal(t, 1, summary.Items[0].Due)
		require.NotNil(t, summary.Items[0].Overdue)
		require.Equal(t, expected, *summary.Items[0].Overdue)
		var results struct{ Items []order }
		s.call("POST", "/api/v1/admin/orders/search", s.admin, "", map[string]string{"issue": "balance_overdue", "department_id": d.ID}, 200, &results)
		require.Len(t, results.Items, expected)
		if expected > 0 {
			require.Equal(t, c.Order.ID, results.Items[0].ID)
		}
		var issues struct {
			Items []struct{ Code, Action string }
		}
		s.call("GET", "/api/v1/admin/operations/issues?order_id="+c.Order.ID, s.admin, "", nil, 200, &issues)
		counts := map[string]int{}
		for _, item := range issues.Items {
			if item.Code == "balance_overdue" {
				require.Equal(t, "review", item.Action)
			}
			counts[item.Code]++
		}
		require.Equal(t, 1, counts["balance_due"])
		require.Equal(t, expected, counts["balance_overdue"])
	}
	check(0)
	// Simulate the deadline only on this synthetic order, then restore its original schedule.
	_, err := s.db.Exec(t.Context(), `UPDATE orders SET starts_at=statement_timestamp(),
 selection=jsonb_set(selection,'{starts_at}',to_jsonb(statement_timestamp())) WHERE id=$1`, c.Order.ID)
	require.NoError(t, err)
	defer func() {
		_, err := s.db.Exec(t.Context(), `UPDATE orders SET starts_at=$2,selection=jsonb_set(selection,'{starts_at}',to_jsonb($2::timestamptz)) WHERE id=$1`, c.Order.ID, h.Order.Selection.StartsAt)
		require.NoError(t, err)
	}()
	check(1)
	body["part"], body["amount_kopecks"] = "balance", h.Order.Amount-dep
	s.call("POST", path, c.Token, "", body, 409, nil)
	o := s.read(c)
	require.Equal(t, "confirmed", o.Status)
	require.Equal(t, dep, o.Deposit)
	require.Equal(t, h.Order.Amount-dep, o.Due)
	require.Empty(t, o.TicketURL)
}
