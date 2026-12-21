package integration

import (
	"bytes"
	"encoding/csv"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestManualRefund(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	c := s.create(s.find(d.ID, 2))
	h := s.hold(c)
	var a attempt
	s.call("POST", "/api/v1/orders/"+c.Order.ID+"/payments", c.Token, "", paymentBody(h, "success"), 202, &a)
	s.waitAttempt(c, a, "accepted")
	path := "/api/v1/admin/orders/" + c.Order.ID
	_, err := s.db.Exec(t.Context(), "UPDATE orders SET confirmed_at=confirmed_at-interval '1 day' WHERE id=$1", c.Order.ID)
	require.NoError(t, err)
	for i, review := range []string{"other_day", "after_start"} {
		if i == 1 {
			_, err = s.db.Exec(t.Context(), `UPDATE orders SET starts_at=now()-interval '10 minutes',selection=jsonb_set(selection,'{starts_at}',to_jsonb(now()-interval '10 minutes')) WHERE id=$1`, c.Order.ID)
			require.NoError(t, err)
			var flags struct {
				Late    bool `json:"late_refund_enabled"`
				Regular bool `json:"refund_enabled"`
			}
			s.call("GET", path+"/settlement", s.admin, "", nil, 200, &flags)
			require.True(t, flags.Late)
			require.False(t, flags.Regular)
		}
		var o staffOrderView
		s.call("GET", path, s.admin, "", nil, 200, &o)
		in := map[string]any{"version": o.Version, "seat_indices": []int{i + 1}}
		if i == 1 {
			s.call("POST", path+"/refund-preview", s.admin, "", in, 409, nil)
			in["manual_review"] = review
		}
		var v struct {
			Review string `json:"manual_review"`
			Amount int64  `json:"refund_kopecks"`
		}
		s.call("POST", path+"/refund-preview", s.admin, "", in, 200, &v)
		require.Equal(t, review, v.Review)
		require.EqualValues(t, 100000, v.Amount)
		in["expected_amount_kopecks"] = v.Amount
		delete(in, "manual_review")
		s.call("POST", path+"/refund", s.admin, "", in, 409, nil)
		in["manual_review"], in["reason"], in["comment"] = review, "customer_request", "Согласовано по заявлению"
		in["statement_ref"] = "З-8"
		s.call("POST", path+"/refund", s.admin, "", in, 400, nil)
		in["receipt_ref"] = "Ч-9"
		key := uuid.NewString()
		s.call("POST", path+"/refund", s.admin, key, in, 200, nil)
		s.call("POST", path+"/refund", s.admin, key, in, 200, nil)
		s.call("POST", path+"/refund", s.admin, "", in, 409, nil)
	}
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	day := s.now.In(zone).Format(time.DateOnly)
	var ledger struct {
		Items  []struct{ Comment string }
		Amount int64 `json:"refund_kopecks"`
	}
	s.call("GET", "/api/v1/admin/reports/refunds?from="+day+"&to="+day+"&order_id="+c.Order.ID, s.admin, "", nil, 200, &ledger)
	require.Len(t, ledger.Items, 2)
	require.Equal(t, h.Order.Amount, ledger.Amount)
	for _, x := range ledger.Items {
		require.Contains(t, x.Comment, "З-8, чек № Ч-9")
	}
}

func TestWithholdingReconciliation(t *testing.T) {
	visitor := visitorSuite(t)
	s := visitor.suite
	s.login()
	d := reviewDepartment(s, "sauna")
	setDeposit(s, d.ID, 50)
	phone := testPhone()
	token := visitor.register(phone, uuid.NewString())["token"].(string)
	var c created
	s.call("POST", "/api/v1/cabinet/orders", token, "", map[string]any{"selection": s.find(d.ID, 1), "buyer": map[string]string{"name": "Посетитель", "phone": phone}}, 201, &c)
	c.Token = token
	h := s.hold(c)
	id := c.Order.ID
	amount := h.Order.Amount
	for _, part := range []string{"deposit", "balance"} {
		in := paymentBody(h, "success")
		in["part"], in["amount_kopecks"] = part, amount/2
		var a attempt
		s.call("POST", "/api/v1/orders/"+id+"/payments", token, "", in, 202, &a)
		s.waitAttempt(c, a, "accepted")
	}
	_, err := s.db.Exec(t.Context(), `UPDATE orders SET starts_at=now()+interval '2 hours',ends_at=now()+interval '3 hours',selection=jsonb_set(selection,'{starts_at}',to_jsonb(now()+interval '2 hours')) WHERE id=$1`, id)
	require.NoError(t, err)
	path := "/api/v1/admin/orders/" + id
	var o staffOrderView
	s.call("GET", path, s.admin, "", nil, 200, &o)
	withheld := (amount*25 + 50) / 100
	s.call("POST", path+"/refund", s.admin, "", map[string]any{"version": o.Version, "expected_amount_kopecks": amount - withheld}, 200, nil)
	var refunds struct {
		Items []struct {
			Amount   int64 `json:"amount_kopecks"`
			Withheld int64 `json:"withheld_kopecks"`
		}
	}
	s.call("GET", "/api/v1/cabinet/refunds?order_id="+id, token, "", nil, 200, &refunds)
	require.Len(t, refunds.Items, 1)
	require.Equal(t, withheld, refunds.Items[0].Withheld)
	require.Equal(t, amount-withheld, refunds.Items[0].Amount)
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	day := s.now.In(zone).Format(time.DateOnly)
	q := "?from=" + day + "&to=" + day + "&department_id=" + d.ID
	var report struct {
		Performance struct {
			Turnover struct {
				Gross    int64 `json:"gross_kopecks"`
				Net      int64 `json:"net_kopecks"`
				Withheld int64 `json:"withheld_kopecks"`
				Refund   int64 `json:"refunded_kopecks"`
			}
		}
	}
	s.call("GET", "/api/v1/admin/reports/period"+q, s.admin, "", nil, 200, &report)
	totals := report.Performance.Turnover
	require.Equal(t, amount, totals.Gross)
	require.Equal(t, amount-withheld, totals.Refund)
	require.Equal(t, withheld, totals.Net)
	require.Equal(t, withheld, totals.Withheld)
	export := func() []byte {
		return s.callBytes("GET", "/api/v1/admin/reports/accounting.csv"+q, s.admin, "", nil, 200)
	}
	data := export()
	require.Equal(t, data, export())
	reader := csv.NewReader(bytes.NewReader(data))
	reader.Comma = ';'
	rows, err := reader.ReadAll()
	require.NoError(t, err)
	require.Len(t, rows, 4)
	keys := map[string]bool{}
	var net, fees int64
	for _, row := range rows[1:] {
		require.Len(t, row, 18)
		require.Empty(t, row[16])
		require.Equal(t, id, row[3])
		require.False(t, keys[row[17]])
		keys[row[17]] = true
		n, err := strconv.ParseInt(row[13], 10, 64)
		require.NoError(t, err)
		net += n
		fee, err := strconv.ParseInt(row[12], 10, 64)
		require.NoError(t, err)
		fees += fee
	}
	require.Equal(t, totals.Net, net)
	require.Equal(t, totals.Withheld, fees)
}
