package integration

import (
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
		Fee  int64 `json:"overtime_kopecks"`
		Paid bool  `json:"overtime_paid"`
	}
	s.call("POST", visit, s.admin, "", scan, 200, &v)
	require.EqualValues(t, 35000, v.Fee)
	require.False(t, v.Paid)
	pay := "/api/v1/admin/orders/" + o.ID + "/overtime"
	body := map[string]any{"shift_id": shift.ID, "test_tender": "card", "expected_amount_kopecks": 100}
	s.call("POST", pay, s.admin, "", body, 409, nil)
	body["expected_amount_kopecks"] = v.Fee
	key := uuid.NewString()
	s.call("POST", pay, s.admin, key, body, 200, &v)
	require.True(t, v.Paid)
	s.call("POST", pay, s.admin, key, body, 200, nil)
	s.call("POST", pay, s.admin, "", body, 409, nil)
	s.call("GET", shifts+"/"+shift.ID, s.admin, "", nil, 200, &shift)
	require.EqualValues(t, 52000, shift.Expected)
	require.EqualValues(t, 35000, shift.Card)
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
	base := "/api/v1/admin/orders/" + o.ID + "/refund"
	for _, i := range []int{1, 2} {
		body := map[string]any{"version": o.Version, "seat_indices": []int{i}}
		var preview struct {
			Amount int64 `json:"refund_kopecks"`
		}
		s.call("POST", base+"-preview", s.admin, "", body, 200, &preview)
		require.Positive(t, preview.Amount)
		body["expected_amount_kopecks"] = preview.Amount + 1
		s.call("POST", base, s.admin, "", body, 409, nil)
		body["expected_amount_kopecks"] = preview.Amount
		key := uuid.NewString()
		s.call("POST", base, s.admin, key, body, 200, &o)
		s.call("POST", base, s.admin, key, body, 200, nil)
		s.call("POST", base, s.admin, "", body, 409, nil)
		if i == 1 {
			var current struct {
				Seats []any `json:"seat_passes"`
			}
			s.call("GET", ticket.Path, "", "", nil, 200, &current)
			require.Len(t, current.Seats, 1)
		}
	}
	s.call("GET", ticket.Path, "", "", nil, 404, nil)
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
