package integration

import (
	"bytes"
	"context"
	"fmt"
	"net/url"
	"testing"
	"time"

	"banya.local/backend/internal/platform"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestIndividualAdmission(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	dep := "/api/v1/admin/departments/" + d.ID + "/booking-policy"
	var policy map[string]any
	s.call("GET", dep, s.admin, "", nil, 200, &policy)
	require.EqualValues(t, 10, policy["web_hold_minutes"])
	require.EqualValues(t, 5, policy["cash_hold_minutes"])
	sel := s.find(d.ID, 2)
	s.call("PATCH", dep, s.admin, "", map[string]any{"version": policy["version"], "web_hold_minutes": 0}, 400, nil)
	s.call("PATCH", dep, s.admin, "", map[string]any{"version": policy["version"], "web_hold_minutes": 12, "cash_hold_minutes": 4, "max_order_seats": 1, "entry_lead_minutes": 15}, 200, &policy)
	s.call("POST", "/api/v1/quotes", "", "", sel, 400, nil)
	s.call("PATCH", dep, s.admin, "", map[string]any{"version": policy["version"], "max_order_seats": 2}, 200, &policy)
	var config map[string]any
	s.call("GET", "/api/v1/departments/"+d.ID+"/booking-config", "", "", nil, 200, &config)
	require.EqualValues(t, 12, config["web_hold_minutes"])
	c := s.create(sel)
	s.hold(c)
	var ok bool
	require.NoError(t, s.db.QueryRow(context.Background(), "SELECT pay_until=least(starts_at,held_at+interval '12 minutes') AND expires_at=least(starts_at,held_at+interval '13 minutes') FROM orders WHERE id=$1", c.Order.ID).Scan(&ok))
	require.True(t, ok)
	s.release(c)
	var price quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
	var shift shiftView
	s.call("POST", shifts, s.admin, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0}, 201, &shift)
	const base = "/api/v1/admin/cashier/holds"
	var o staffOrderView
	s.call("POST", base, s.admin, "", map[string]any{"selection": sel, "buyer": map[string]string{"name": "Test", "phone": "+79000000043"}, "expected_amount_kopecks": price.Amount}, 201, &o)
	require.NoError(t, s.db.QueryRow(context.Background(), "SELECT expires_at=least(starts_at,held_at+interval '4 minutes') FROM orders WHERE id=$1", o.ID).Scan(&ok))
	require.True(t, ok)
	s.call("POST", base+"/"+o.ID+"/confirm", s.admin, "", map[string]any{"version": o.Version, "shift_id": shift.ID, "test_tender": "card", "expected_amount_kopecks": price.Amount}, 200, &o)
	s.call("GET", shifts+"/"+shift.ID, s.admin, "", nil, 200, &shift)
	s.call("POST", shifts+"/"+shift.ID+"/close", s.admin, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, nil)
	u, err := url.Parse(o.TicketURL)
	require.NoError(t, err)
	var ticket struct {
		Code  string `json:"verification_code"`
		Seats []struct {
			Code string `json:"verification_code"`
		} `json:"seat_passes"`
	}
	s.call("GET", u.Path, "", "", nil, 200, &ticket)
	require.Len(t, ticket.Seats, 2)
	s.call("GET", u.Path+"/pdf", "", "", nil, 200, nil)
	username, password := uuid.NewString(), uuid.NewString()
	var emp employeeView
	s.call("POST", "/api/v1/admin/employees", s.admin, "", map[string]any{"username": username, "display_name": "QA controller", "role": "controller", "password": password, "bath_ids": []int{d.BathID}}, 201, &emp)
	t.Cleanup(func() {
		s.call("PATCH", "/api/v1/admin/employees/"+emp.ID, s.admin, "", map[string]any{"version": emp.Version, "active": false}, 200, nil)
	})
	var session struct {
		Token string `json:"access_token"`
	}
	s.call("POST", "/api/v1/admin/sessions", "", "", map[string]string{"username": username, "password": password}, 201, &session)
	token := session.Token
	s.call("GET", base, token, "", nil, 403, nil)
	const visit = "/api/v1/admin/tickets/visit"
	scope := map[string]any{"code": ticket.Code, "bath_id": d.BathID, "department_id": "wrong-department"}
	s.call("POST", "/api/v1/admin/tickets/verify", token, "", scope, 404, nil)
	scope["action"] = "enter"
	s.call("POST", visit, token, "", scope, 404, nil)
	delete(scope, "action")
	scope["department_id"] = d.ID
	scope["bath_id"] = d.BathID + 1
	s.call("POST", "/api/v1/admin/tickets/verify", token, "", scope, 404, nil)
	scope["bath_id"] = d.BathID
	s.call("POST", "/api/v1/admin/tickets/verify", token, "", scope, 200, nil)
	state := func(code, want string) {
		var v struct {
			State string `json:"admission_state"`
		}
		s.call("POST", "/api/v1/admin/tickets/verify", token, "", map[string]any{"code": code}, 200, &v)
		require.Equal(t, want, v.State)
	}
	adjust := func(minutes int) {
		_, err := s.db.Exec(context.Background(), "UPDATE orders SET starts_at=clock_timestamp()+$2::int*interval '1 minute',ends_at=clock_timestamp()+interval '2 hours' WHERE id=$1", o.ID, minutes)
		require.NoError(t, err)
	}
	adjust(20)
	first := ticket.Seats[0].Code
	state(first, "too_early")
	scan := map[string]any{"code": first, "bath_id": d.BathID, "action": "enter"}
	s.call("POST", visit, token, "", scan, 409, nil)
	adjust(10)
	state(first, "available")
	type result struct {
		status int
		err    error
	}
	results := make(chan result, 2)
	for range 2 {
		go func() {
			code, _, err := s.raw("POST", visit, token, uuid.NewString(), scan)
			results <- result{code, err}
		}()
	}
	a, b := <-results, <-results
	require.NoError(t, a.err)
	require.NoError(t, b.err)
	require.ElementsMatch(t, []int{200, 409}, []int{a.status, b.status})
	state(first, "inside")
	var current struct {
		Items []struct {
			Revision string `json:"visit_revision"`
		}
	}
	s.call("GET", "/api/v1/admin/visits?department_id="+d.ID+"&status=inside", token, "", nil, 200, &current)
	require.Len(t, current.Items, 1)
	correct := "/api/v1/admin/orders/" + o.ID + "/visit-correction"
	in := map[string]any{"action": "undo_enter", "visit_revision": current.Items[0].Revision, "bath_id": d.BathID, "department_id": d.ID, "seat_index": 1, "reason": "Ошибочно отсканирован билет"}
	s.call("POST", correct, token, "", in, 403, nil)
	in["reason"] = "   "
	s.call("POST", correct, s.admin, "", in, 400, nil)
	in["reason"] = "Ошибочно отсканирован билет"
	in["seat_index"] = 2
	s.call("POST", correct, s.admin, "", in, 404, nil)
	in["seat_index"] = 1
	for range 2 {
		go func() {
			code, _, err := s.raw("POST", correct, s.admin, uuid.NewString(), in)
			results <- result{code, err}
		}()
	}
	a, b = <-results, <-results
	require.NoError(t, a.err)
	require.NoError(t, b.err)
	require.ElementsMatch(t, []int{200, 404}, []int{a.status, b.status})
	state(first, "available")
	s.call("POST", visit, token, "", scan, 200, nil)
	s.call("POST", correct, s.admin, "", in, 409, nil)
	var audited int
	require.NoError(t, s.db.QueryRow(context.Background(), "SELECT count(*) FROM audit WHERE entity_id=$1 AND action='visit.undo_enter' AND after_value->'before'->>'entered_by' IS NOT NULL", o.ID).Scan(&audited))
	require.Equal(t, 1, audited)
	state(ticket.Code, "other_pass_used")
	scan["code"] = ticket.Code
	s.call("POST", visit, token, "", scan, 409, nil)
	scan["code"] = ticket.Seats[1].Code
	s.call("POST", visit, token, "", scan, 200, nil)
	scan["action"] = "exit"
	s.call("POST", visit, token, "", scan, 200, nil)
	state(first, "inside")
	state(ticket.Seats[1].Code, "exited")
	manual := "/api/v1/admin/orders/" + o.ID + "/manual-exit"
	body := map[string]any{"seat_index": 1, "reason": "Потерян билет", "bath_id": d.BathID, "action": "exit"}
	s.call("POST", manual, token, "", body, 403, nil)
	s.call("POST", manual, s.admin, "", body, 200, nil)
	state(first, "exited")
}

func TestWalkinChildAndOvertime(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	var info managedDepartment
	s.call("POST", fmt.Sprintf("/api/v1/admin/baths/%d/departments", d.BathID), s.admin, "", map[string]any{"name": "Душ", "mode": "info", "active": true}, 202, &info)
	s.waitDepartment(info.ID)
	path := "/api/v1/admin/walkins/" + info.ID
	public := "/api/v1/walkins/" + info.ID
	s.call("GET", public, "", "", nil, 404, nil)
	setup := map[string]any{"version": 0, "unit_kopecks": 35000, "duration_minutes": 60, "enabled": true, "capacity": 3, "child_kopecks": 17000, "overtime_minutes": 30, "overtime_kopecks": 17500}
	s.call("PUT", path, s.admin, "", setup, 200, nil)
	var shift shiftView
	s.call("POST", shifts, s.admin, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0}, 201, &shift)
	sale := map[string]any{"version": 1, "shift_id": shift.ID, "guests": []map[string]int{{"age": 30, "count": 1}, {"age": 7, "count": 1}, {"age": 2, "count": 1}}, "test_tender": "cash", "expected_amount_kopecks": 52000}
	var o staffOrderView
	s.call("POST", path+"/sales", s.admin, "", sale, 201, &o)
	var availability struct{ Available int }
	s.call("GET", public, "", "", nil, 200, &availability)
	require.Zero(t, availability.Available)
	u, err := url.Parse(o.TicketURL)
	require.NoError(t, err)
	var pass struct {
		Code string `json:"verification_code"`
	}
	s.call("GET", u.Path, "", "", nil, 200, &pass)
	scan := map[string]any{"code": pass.Code, "bath_id": d.BathID, "action": "enter"}
	const visit = "/api/v1/admin/tickets/visit"
	s.call("POST", visit, s.admin, "", scan, 200, nil)
	setup["version"] = 1
	setup["overtime_kopecks"] = 1
	s.call("PUT", path, s.admin, "", setup, 200, nil)
	_, err = s.db.Exec(context.Background(), "UPDATE orders SET starts_at=clock_timestamp()-interval '91 minutes',ends_at=clock_timestamp()-interval '31 minutes' WHERE id=$1", o.ID)
	require.NoError(t, err)
	scan["action"] = "exit"
	var v struct {
		Revision string `json:"visit_revision"`
		Fee      int64  `json:"overtime_kopecks"`
		Paid     bool   `json:"overtime_paid"`
	}
	s.call("POST", visit, s.admin, "", scan, 200, &v)
	require.EqualValues(t, 35000, v.Fee)
	require.False(t, v.Paid)
	correct := "/api/v1/admin/orders/" + o.ID + "/visit-correction"
	fix := map[string]any{"action": "undo_exit", "visit_revision": v.Revision, "bath_id": d.BathID, "department_id": info.ID, "seat_index": 0, "reason": "Выход отмечен по ошибке"}
	setup["version"], setup["capacity"] = 2, 2
	s.call("PUT", path, s.admin, "", setup, 200, nil)
	s.call("POST", correct, s.admin, "", fix, 409, nil)
	setup["version"], setup["capacity"] = 3, 3
	s.call("PUT", path, s.admin, "", setup, 200, nil)
	correctionKey := uuid.NewString()
	s.call("POST", correct, s.admin, correctionKey, fix, 200, nil)
	s.call("GET", public, "", "", nil, 200, &availability)
	require.Zero(t, availability.Available)
	s.call("POST", visit, s.admin, "", scan, 200, &v)
	s.call("POST", correct, s.admin, correctionKey, fix, 200, nil)
	s.call("POST", correct, s.admin, "", fix, 409, nil)
	pay := "/api/v1/admin/orders/" + o.ID + "/overtime"
	body := map[string]any{"shift_id": shift.ID, "test_tender": "card", "expected_amount_kopecks": 100}
	s.call("POST", pay, s.admin, "", body, 409, nil)
	body["expected_amount_kopecks"] = v.Fee
	key := uuid.NewString()
	s.call("POST", pay, s.admin, key, body, 200, &v)
	require.True(t, v.Paid)
	fix["visit_revision"] = v.Revision
	s.call("POST", correct, s.admin, "", fix, 409, nil)
	s.call("POST", pay, s.admin, key, body, 200, nil)
	s.call("POST", pay, s.admin, "", body, 409, nil)
	s.call("GET", shifts+"/"+shift.ID, s.admin, "", nil, 200, &shift)
	require.EqualValues(t, 52000, shift.Expected)
	require.EqualValues(t, 35000, shift.Card)
	require.EqualValues(t, 35000, shift.CardOvertime)
	require.EqualValues(t, 52000, shift.CashSales)
	require.Zero(t, shift.CardSales)
	s.call("GET", shifts+"/"+shift.ID+"/sales", s.admin, "", nil, 200, nil)
	s.call("POST", shifts+"/"+shift.ID+"/close", s.admin, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, nil)
	s.call("GET", public, "", "", nil, 200, &availability)
	require.Equal(t, 3, availability.Available)
}

func TestCounterReserve(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	path := "/api/v1/admin/departments/" + d.ID + "/booking-policy"
	sel := s.find(d.ID, 1)
	c := s.create(sel)
	var p map[string]any
	s.call("GET", path, s.admin, "", nil, 200, &p)
	s.call("PATCH", path, s.admin, "", map[string]any{"version": p["version"], "counter_resource_ids": []string{"bad-id"}}, 400, nil)
	s.call("PATCH", path, s.admin, "", map[string]any{"version": p["version"], "counter_resource_ids": sel.ResourceIDs, "release_before_minutes": 0}, 200, &p)
	s.call("POST", "/api/v1/orders/"+c.Order.ID+"/hold", c.Token, "", map[string]any{}, 409, nil)
	s.call("POST", "/api/v1/orders", "", "", map[string]any{"selection": sel, "buyer": map[string]string{"name": "Иван", "phone": "+79000000043"}}, 409, nil)
	free := s.find(d.ID, 1)
	require.NotEqual(t, sel.ResourceIDs, free.ResourceIDs)
	var sale staffOrderView
	const base = "/api/v1/admin/cashier/holds"
	s.call("POST", base, s.admin, "", map[string]any{"selection": sel, "buyer": map[string]string{"name": "Test", "phone": "+79000000043"}, "expected_amount_kopecks": c.Order.Amount}, 201, &sale)
	s.call("POST", base+"/"+sale.ID+"/release", s.admin, "", map[string]any{"version": sale.Version}, 200, nil)
	s.call("PATCH", path, s.admin, "", map[string]any{"version": p["version"], "counter_resource_ids": []string{}}, 200, &p)
	s.hold(c)
	s.release(c)
}

func TestCheckoutGraceAndRefund(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	sel := s.find(d.ID, 2)
	c := s.create(sel)
	h := s.hold(c)
	path := "/api/v1/orders/" + c.Order.ID
	var a attempt
	s.call("POST", path+"/payments", c.Token, "", paymentBody(h, "success"), 202, &a)
	s.waitAttempt(c, a, "accepted")
	var o staffOrderView
	s.call("GET", path, c.Token, "", nil, 200, &o)
	ticket, err := url.Parse(o.TicketURL)
	require.NoError(t, err)

	oldPDF := s.callBytes("GET", ticket.Path+"/pdf", "", "", nil, 200)
	var original struct {
		Code  string `json:"verification_code"`
		Seats []struct {
			Code string `json:"verification_code"`
		} `json:"seat_passes"`
	}
	s.call("GET", ticket.Path, "", "", nil, 200, &original)
	require.Len(t, original.Seats, 2)
	base := "/api/v1/admin/orders/" + o.ID + "/refund"
	for _, i := range []int{1, 2} {
		body := map[string]any{"version": o.Version, "seat_indices": []int{i}}
		var preview struct {
			Amount int64 `json:"refund_kopecks"`
		}
		s.call("POST", base+"-preview", s.admin, "", body, 200, &preview)
		require.Positive(t, preview.Amount)
		body["reason"] = "staff_error"
		body["expected_amount_kopecks"] = preview.Amount
		s.call("POST", base, s.admin, "", body, 400, nil)
		body["comment"] = "  Ошибка в числе гостей  "
		body["expected_amount_kopecks"] = preview.Amount + 1
		s.call("POST", base, s.admin, "", body, 409, nil)
		body["expected_amount_kopecks"] = preview.Amount
		key := uuid.NewString()
		s.call("POST", base, s.admin, key, body, 200, &o)
		s.call("POST", base, s.admin, key, body, 200, nil)
		s.call("POST", base, s.admin, "", body, 409, nil)
		if i == 1 {
			var current struct {
				Seats    []any `json:"seat_passes"`
				Refunded int64 `json:"refunded_kopecks"`
			}
			s.call("GET", ticket.Path, "", "", nil, 200, &current)
			require.Len(t, current.Seats, 1)
			require.Equal(t, preview.Amount, current.Refunded)

			pdf := s.callBytes("GET", ticket.Path+"/pdf", "", "", nil, 200)
			require.True(t, len(pdf) > 0 && !bytes.Equal(oldPDF, pdf))
			for code, status := range map[string]int{original.Code: 404, original.Seats[0].Code: 404, original.Seats[1].Code: 200} {
				s.call("POST", "/api/v1/admin/tickets/verify", s.admin, "", map[string]string{"code": code}, status, nil)
			}
		}
	}
	s.call("GET", ticket.Path, "", "", nil, 404, nil)
	s.call("GET", ticket.Path+"/pdf", "", "", nil, 404, nil)
	zone, e := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, e)
	date := s.now.In(zone).Format(time.DateOnly)
	report := "/api/v1/admin/reports/refunds?from=" + date + "&to=" + s.now.In(zone).AddDate(0, 0, 1).Format(time.DateOnly) + "&order_id=" + o.ID
	var ledger struct {
		Items  []struct{ Reason, Comment string }
		Count  int
		Amount int64 `json:"refund_kopecks"`
	}
	s.call("GET", report+"&limit=1", s.admin, "", nil, 200, &ledger)
	require.Equal(t, 2, ledger.Count)
	require.Len(t, ledger.Items, 1)
	require.Equal(t, h.Order.Amount, ledger.Amount)
	require.Equal(t, "staff_error", ledger.Items[0].Reason)
	require.Equal(t, "Ошибка в числе гостей", ledger.Items[0].Comment)
	s.call("GET", report+"&offset=2", s.admin, "", nil, 200, &ledger)
	require.Empty(t, ledger.Items)
	require.Equal(t, 2, ledger.Count)
	var settlement struct {
		Enabled bool `json:"refund_enabled"`
	}
	s.call("GET", "/api/v1/admin/orders/"+o.ID+"/settlement", s.admin, "", nil, 200, &settlement)
	require.False(t, settlement.Enabled)
	c = s.create(sel)
	h = s.hold(c)
	_, err = s.db.Exec(context.Background(), "UPDATE orders SET held_at=clock_timestamp()-interval '610 seconds',pay_until=clock_timestamp()-interval '10 seconds',expires_at=clock_timestamp()+interval '50 seconds' WHERE id=$1", c.Order.ID)
	require.NoError(t, err)
	s.call("POST", "/api/v1/orders/"+c.Order.ID+"/payments", c.Token, "", paymentBody(h, "success"), 409, nil)
	require.Equal(t, "held", s.read(c).Status)
	// Two events arrive during the processing minute. Only the result emitted before the cutoff is eligible.
	for _, tc := range []struct {
		age    time.Duration
		status string
	}{{0, "rejected"}, {20 * time.Second, "accepted"}} {
		pid := uuid.NewString()
		_, err = s.pay.Exec(context.Background(), "INSERT INTO attempts(id,order_id,idempotency_hash,request_hash,amount_kopecks,currency,outcome,status) VALUES($1,$2,$3,$4,$5,'RUB','success','pending')", pid, c.Order.ID, uuid.NewString(), "grace-fixture", h.Order.Amount)
		require.NoError(t, err)
		s.publish(platform.Event{ID: uuid.NewString(), Type: "payment.result", Version: 1, AggregateID: c.Order.ID, OccurredAt: time.Now().Add(-tc.age), Data: mustJSON(platform.PaymentResult{PaymentID: pid, OrderID: c.Order.ID, Amount: h.Order.Amount, Currency: "RUB", Outcome: "success"})})
		s.waitAttempt(c, attempt{ID: pid}, tc.status)
	}
	require.Equal(t, "confirmed", s.read(c).Status)
}

func TestOnlineReserve(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	path := "/api/v1/admin/departments/" + d.ID + "/booking-policy"
	sel := s.find(d.ID, 1)
	var p map[string]any
	s.call("GET", path, s.admin, "", nil, 200, &p)
	s.call("PATCH", path, s.admin, "", map[string]any{"version": p["version"], "online_resource_ids": []string{"bad-id"}}, 400, nil)
	s.call("PATCH", path, s.admin, "", map[string]any{"version": p["version"], "online_resource_ids": sel.ResourceIDs}, 200, &p)
	s.call("PATCH", path, s.admin, "", map[string]any{"version": p["version"], "counter_resource_ids": sel.ResourceIDs}, 400, nil)
	c := s.create(sel)
	body := map[string]any{"selection": sel, "buyer": map[string]string{"name": "Иван", "phone": "+79000000043"}, "expected_amount_kopecks": c.Order.Amount}
	const holds = "/api/v1/admin/cashier/holds"
	s.call("POST", holds, s.admin, "", body, 409, nil)
	s.hold(c)
	s.release(c)
	s.call("PATCH", path, s.admin, "", map[string]any{"version": p["version"], "online_resource_ids": []string{}}, 200, &p)
	var sale staffOrderView
	s.call("POST", holds, s.admin, "", body, 201, &sale)
	s.call("POST", holds+"/"+sale.ID+"/release", s.admin, "", map[string]any{"version": sale.Version}, 200, nil)
}
