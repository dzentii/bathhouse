package integration

import (
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestBenefitSale(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	var cfg map[string]any
	s.call("GET", "/api/v1/departments/"+d.ID+"/booking-config", "", "", nil, 200, &cfg)
	tariffs := cfg["tariffs"].(map[string]any)
	rule := tariffs["rules"].([]any)[0].(map[string]any)
	benefit := map[string]any{"name": "Льгота QA", "document": "Удостоверение", "price_kopecks": 60000}
	save := func(status int) {
		s.call("PUT", "/api/v1/admin/tariffs/"+d.ID, s.admin, "", map[string]any{"version": cfg["tariff_version"], "tariffs": tariffs}, status, nil)
	}
	rule["benefits"] = []any{benefit, benefit}
	save(400)
	rule["benefits"] = []any{benefit}
	save(200)
	actor := s.loginAtBath(int(d.BathID), "cashier")
	var shift shiftView
	s.call("POST", shifts, actor, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0}, 201, &shift)
	sel := s.find(d.ID, 2)
	sel.StartsAt = sel.StartsAt.Add(48 * time.Hour)
	sel.EndsAt = sel.EndsAt.Add(48 * time.Hour)
	var q quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &q)
	require.EqualValues(t, 200000, q.Amount)
	const base = "/api/v1/admin/cashier/holds"
	seat := map[string]any{"seat_index": 2, "name": "Льгота QA"}
	in := map[string]any{"selection": sel, "buyer": map[string]string{"name": "Тест", "phone": "+79000000043"}, "benefit_seats": []any{seat}, "benefit_quote_hash": "stale", "expected_amount_kopecks": 160000}
	s.call("POST", base, actor, "", in, 409, nil)
	in["benefit_quote_hash"] = q.Hash
	s.call("POST", "/api/v1/admin/orders/payment-links", s.admin, "", in, 400, nil)
	s.call("POST", "/api/v1/orders", "", "", in, 400, nil)
	in["benefit_seats"] = []any{seat, seat}
	s.call("POST", base, actor, "", in, 400, nil)
	in["benefit_seats"] = []any{seat}
	seat["name"] = "Чужая льгота"
	s.call("POST", base, actor, "", in, 400, nil)
	seat["name"] = "Льгота QA"
	var o staffOrderView
	s.call("POST", base, actor, "", in, 201, &o)
	require.EqualValues(t, 160000, o.Amount)
	pay := map[string]any{"version": o.Version, "shift_id": shift.ID, "expected_amount_kopecks": o.Amount, "test_tender": "cash"}
	s.call("POST", base+"/"+o.ID+"/confirm", actor, "", pay, 400, nil)
	pay["benefits_checked"] = true
	s.call("POST", base+"/"+o.ID+"/confirm", actor, "", pay, 200, &o)
	path := "/api/v1/admin/orders/" + o.ID
	placement := map[string]any{"starts_at": sel.StartsAt.AddDate(0, 0, 1), "ends_at": sel.EndsAt.AddDate(0, 0, 1), "resource_ids": sel.ResourceIDs, "expected_amount_kopecks": o.Amount}
	s.call("POST", path+"/reschedule", s.admin, "", map[string]any{"version": o.Version, "reason": "Проверка переноса", "placement": placement}, 200, &o)
	require.EqualValues(t, 160000, o.Amount)
	var desk shiftView
	s.call("POST", shifts, s.admin, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 160000}, 201, &desk)
	for _, x := range []struct{ seat, amount int }{{2, 60000}, {1, 100000}} {
		body := map[string]any{"version": o.Version, "seat_indices": []int{x.seat}}
		var v struct {
			Amount int `json:"refund_kopecks"`
		}
		s.call("POST", path+"/refund-preview", s.admin, "", body, 200, &v)
		require.Equal(t, x.amount, v.Amount)
		body["shift_id"], body["expected_amount_kopecks"] = desk.ID, x.amount
		s.call("POST", path+"/refund", s.admin, "", body, 200, &o)
	}
	for token, id := range map[string]string{s.admin: desk.ID, actor: shift.ID} {
		var current shiftView
		s.call("GET", shifts+"/"+id, token, "", nil, 200, &current)
		s.call("POST", shifts+"/"+id+"/close", token, "", map[string]any{"version": current.Version, "actual_kopecks": current.Expected}, 200, nil)
	}
}

func TestSaunaAgeProof(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "sauna")
	var cfg map[string]any
	s.call("GET", "/api/v1/departments/"+d.ID+"/booking-config", "", "", nil, 200, &cfg)
	tariffs := cfg["tariffs"].(map[string]any)
	tariffs["rules"].([]any)[0].(map[string]any)["extra_hourly_kopecks"] = 30000
	s.call("PUT", "/api/v1/admin/tariffs/"+d.ID, s.admin, "", map[string]any{"version": cfg["tariff_version"], "tariffs": tariffs}, 200, nil)
	sel := s.find(d.ID, 1)
	sel.Guests = append(sel.Guests, map[string]any{"age": 12, "count": 1})
	c := s.create(sel)
	h := s.hold(c)
	var a attempt
	s.call("POST", "/api/v1/orders/"+c.Order.ID+"/payments", c.Token, "", paymentBody(h, "success"), 202, &a)
	s.waitAttempt(c, a, "accepted")
	o := s.read(c)
	u, err := url.Parse(o.TicketURL)
	require.NoError(t, err)
	var ticket struct {
		Code  string `json:"verification_code"`
		Visit struct {
			Checks int `json:"age_checks"`
		}
	}
	s.call("GET", u.Path, "", "", nil, 200, &ticket)
	require.Equal(t, 1, ticket.Visit.Checks)
	_, err = s.db.Exec(t.Context(), "UPDATE orders SET starts_at=now()-interval '1 minute',ends_at=now()+interval '59 minutes' WHERE id=$1", o.ID)
	require.NoError(t, err)
	body := map[string]any{"code": ticket.Code, "bath_id": d.BathID, "action": "enter"}
	const path = "/api/v1/admin/tickets/visit"
	actor := s.loginAtBath(int(d.BathID), "controller")
	s.call("POST", path, actor, "", body, 409, nil)
	body["age_checked"] = true
	s.call("POST", path, actor, "", body, 200, nil)
	delete(body, "age_checked")
	body["action"] = "exit"
	s.call("POST", path, actor, "", body, 200, nil)
}
