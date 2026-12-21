package integration

import (
	"context"
	"encoding/json"
	"net/url"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func setDeposit(s *suite, id string, percent int) {
	path := "/api/v1/admin/departments/" + id + "/booking-policy"
	var cfg struct{ Version int }
	s.call("GET", path, s.admin, "", nil, 200, &cfg)
	s.call("PATCH", path, s.admin, "", map[string]int{"version": cfg.Version, "sauna_deposit_percent": percent}, 200, nil)
}

type settlementView struct {
	Version        int
	State          string
	Recorded       int64 `json:"recorded_kopecks"`
	Due            int64 `json:"balance_due_kopecks"`
	Reconciliation struct {
		State    string
		Refunded int64 `json:"bank_refunded_kopecks"`
	}
}

func TestSplitSauna(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "sauna")
	sel := s.find(d.ID, 1)
	var q quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &q)
	require.Zero(t, q.Deposit)
	setDeposit(s, d.ID, 50)
	for _, cancel := range []bool{true, false} {
		c := s.create(sel)
		h := s.hold(c)
		dep := (h.Order.Amount + 1) / 2
		due := h.Order.Amount - dep
		require.Equal(t, dep, h.Order.Quote.Deposit)
		id := c.Order.ID
		path := "/api/v1/orders/" + id + "/payments"
		base := "/api/v1/admin/orders/" + id
		body := paymentBody(h, "success")
		body["part"] = "balance"
		s.call("POST", path, c.Token, "", body, 409, nil)
		body["part"] = "deposit"
		s.call("POST", path, c.Token, "", body, 409, nil)
		body["amount_kopecks"] = dep
		var a attempt
		key := uuid.NewString()
		s.call("POST", path, c.Token, key, body, 202, &a)
		s.waitAttempt(c, a, "accepted")
		var replay attempt
		s.call("POST", path, c.Token, key, body, 200, &replay)
		require.Equal(t, a.ID, replay.ID)
		s.call("POST", path, c.Token, "", body, 409, nil)
		o := s.read(c)
		require.Equal(t, "confirmed", o.Status)
		require.Empty(t, o.TicketURL)
		require.Equal(t, dep, o.Deposit)
		require.Equal(t, due, o.Due)
		var partial staffOrderView
		s.call("GET", base, s.admin, "", nil, 200, &partial)
		s.call("POST", base+"/reschedule", s.admin, "", map[string]any{"version": partial.Version, "reason": "Проверка предоплаты", "placement": map[string]any{
			"resource_ids": sel.ResourceIDs, "starts_at": sel.StartsAt.Add(24 * time.Hour), "ends_at": sel.EndsAt.Add(24 * time.Hour), "expected_amount_kopecks": o.Amount}}, 409, nil)
		var blocked bool
		require.NoError(t, s.db.QueryRow(context.Background(), "SELECT ticket_hash IS NULL AND ticket_expires_at IS NULL AND EXISTS(SELECT FROM allocations WHERE order_id=$1 AND active) FROM orders WHERE id=$1", id).Scan(&blocked))
		require.True(t, blocked)
		var v settlementView
		s.call("GET", base+"/settlement", s.admin, "", nil, 200, &v)
		require.Equal(t, "partially_paid", v.State)
		require.Equal(t, "mock", v.Reconciliation.State)
		require.Equal(t, dep, v.Recorded)
		require.Equal(t, due, v.Due)
		var search struct{ Items []order }
		s.call("POST", "/api/v1/admin/orders/search", s.admin, "", map[string]string{"issue": "balance_due", "department_id": d.ID}, 200, &search)
		require.Len(t, search.Items, 1)
		require.Equal(t, id, search.Items[0].ID)
		body["part"], body["amount_kopecks"] = "balance", due
		if cancel {
			in := map[string]any{"version": v.Version}
			var preview struct {
				Amount   int64 `json:"refund_kopecks"`
				Withheld int64 `json:"withheld_kopecks"`
			}
			s.call("POST", base+"/refund-preview", s.admin, "", in, 200, &preview)
			require.Equal(t, dep, preview.Amount+preview.Withheld)
			in["expected_amount_kopecks"] = preview.Amount
			s.call("POST", base+"/refund", s.admin, "", in, 200, nil)
			s.call("POST", path, c.Token, "", body, 409, nil)
			require.Zero(t, s.read(c).Due)
			continue
		}
		setDeposit(s, d.ID, 0)
		body["outcome"] = "declined"
		s.call("POST", path, c.Token, "", body, 202, &a)
		s.waitAttempt(c, a, "declined")
		require.Empty(t, s.read(c).TicketURL)
		body["outcome"] = "success"
		type reply struct {
			code int
			data []byte
			err  error
		}
		ch := make(chan reply, 2)
		for range 2 {
			go func() {
				code, data, err := s.raw("POST", path, c.Token, uuid.NewString(), body)
				ch <- reply{code, data, err}
			}()
		}
		var codes []int
		for range 2 {
			r := <-ch
			require.NoError(t, r.err)
			codes = append(codes, r.code)
			if r.code == 202 {
				require.NoError(t, json.Unmarshal(r.data, &a))
			}
		}
		require.ElementsMatch(t, []int{202, 409}, codes)
		s.waitAttempt(c, a, "accepted")
		o = s.read(c)
		require.NotEmpty(t, o.TicketURL)
		require.Zero(t, o.Due)
		require.NotNil(t, o.BalanceAt)
		require.NotNil(t, o.Confirmed)
		s.call("GET", base+"/settlement", s.admin, "", nil, 200, &v)
		require.Equal(t, "paid", v.State)
		require.Equal(t, h.Order.Amount, v.Recorded)
		for at, expected := range map[time.Time]int64{*o.Confirmed: dep, *o.BalanceAt: due} {
			params := url.Values{"department_id": {d.ID}, "from": {at.Format(time.RFC3339Nano)}, "until": {at.Add(time.Microsecond).Format(time.RFC3339Nano)}}
			var report struct {
				Deposits int64 `json:"deposits_kopecks"`
				Balances int64 `json:"balances_kopecks"`
				Count    int
				Amount   int64 `json:"amount_kopecks"`
			}
			s.call("GET", "/api/v1/admin/reports/sales?"+params.Encode(), s.admin, "", nil, 200, &report)
			require.Equal(t, 1, report.Count)
			require.Equal(t, expected, report.Amount)
			if at.Equal(*o.Confirmed) {
				require.Equal(t, dep, report.Deposits)
				require.Zero(t, report.Balances)
			} else {
				require.Zero(t, report.Deposits)
				require.Equal(t, due, report.Balances)
			}
		}
	}
}
