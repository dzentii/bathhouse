package integration

import (
	"context"
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestBlockedCashierHandoff(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	const employees = "/api/v1/admin/employees"
	const holds = "/api/v1/admin/cashier/holds"
	const inbox = "/api/v1/admin/cashier/handoffs"
	create := func() (employeeView, string, shiftView) {
		user, password := "qa-"+uuid.NewString(), uuid.NewString()
		var e employeeView
		s.call("POST", employees, s.admin, "", map[string]any{"username": user, "display_name": "Кассир", "password": password, "role": "cashier", "bath_ids": []int{d.BathID}}, 201, &e)
		var session struct {
			Token string `json:"access_token"`
		}
		s.call("POST", "/api/v1/admin/sessions", "", "", map[string]string{"username": user, "password": password}, 201, &session)
		var sh shiftView
		s.call("POST", shifts, session.Token, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 500}, 201, &sh)
		return e, session.Token, sh
	}
	old, oldToken, original := create()
	next, token, shift := create()
	sel := s.find(d.ID, 1)
	var price quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
	body := map[string]any{"selection": sel, "buyer": map[string]string{"name": "Тест", "phone": "+79000000043"}, "expected_amount_kopecks": price.Amount}
	var o staffOrderView
	// Two terminals race to accept the same reservation. A retried create
	// by its former owner must not return the cached buyer or ticket.
	createKey := uuid.NewString()
	s.call("POST", holds, s.admin, createKey, body, 201, &o)
	first := holds + "/" + o.ID
	var grant struct{ Version int64 }
	s.call("POST", first+"/handoff", s.admin, "", map[string]any{"version": o.Version, "shift_id": shift.ID, "action": "offer", "reason": "Другая касса"}, 200, &grant)
	request := map[string]any{"version": grant.Version, "shift_id": shift.ID, "action": "accept"}
	type reply struct {
		status int
		err    error
	}
	start := make(chan struct{})
	replies := make(chan reply, 2)
	for range 2 {
		go func() {
			<-start
			code, _, err := s.raw("POST", first+"/accept", token, uuid.NewString(), request)
			replies <- reply{code, err}
		}()
	}
	close(start)
	a, b := <-replies, <-replies
	require.NoError(t, a.err)
	require.NoError(t, b.err)
	require.ElementsMatch(t, []int{200, 404}, []int{a.status, b.status})
	s.call("POST", holds, s.admin, createKey, body, 409, nil)
	s.call("GET", first, s.admin, "", nil, 404, nil)
	s.call("GET", first, token, "", nil, 200, &o)
	s.call("POST", first+"/release", token, "", map[string]any{"version": o.Version}, 200, nil)
	s.call("POST", holds, oldToken, "", body, 201, &o)
	expires := o.ExpiresAt
	path := holds + "/" + o.ID
	list := "/api/v1/admin/orders?status=held&cashier_id=" + old.ID
	var results struct{ Items []staffOrderView }
	s.call("GET", list, s.admin, "", nil, 200, &results)
	require.Len(t, results.Items, 1)
	require.Equal(t, o.ID, results.Items[0].ID)
	s.call("PATCH", employees+"/"+old.ID, s.admin, "", map[string]any{"version": old.Version, "active": false}, 200, nil)
	s.call("GET", path, oldToken, "", nil, 401, nil)
	var open struct{ Items []shiftView }
	active := shifts + "?status=open&actor_id=" + old.ID
	s.call("GET", active, s.admin, "", nil, 200, &open)
	require.Len(t, open.Items, 1)
	require.Equal(t, original.ID, open.Items[0].ID)
	s.call("GET", active, token, "", nil, 200, &open)
	require.Empty(t, open.Items)
	s.call("GET", path, token, "", nil, 404, nil)
	s.call("POST", shifts+"/"+original.ID+"/close", s.admin, "", map[string]any{"version": original.Version, "actual_kopecks": 500, "comment": "Блокировка кассира"}, 200, nil)
	offer := map[string]any{"version": o.Version, "shift_id": shift.ID, "action": "offer", "reason": "Передача оформления"}
	s.call("POST", path+"/handoff", token, "", offer, 403, nil)
	var ack struct{ Version int64 }
	s.call("POST", path+"/handoff", s.admin, "", offer, 200, &ack)
	s.call("POST", path+"/handoff", s.admin, "", offer, 409, nil)
	var pending struct{ Items []map[string]any }
	s.call("GET", inbox, token, "", nil, 200, &pending)
	require.Len(t, pending.Items, 1)
	require.NotContains(t, pending.Items[0], "buyer")
	s.call("GET", inbox, s.admin, "", nil, 200, &pending)
	require.Empty(t, pending.Items)
	accept := map[string]any{"version": ack.Version, "shift_id": shift.ID, "action": "accept"}
	s.call("POST", path+"/accept", s.admin, "", accept, 404, nil)
	offer["version"], offer["action"] = ack.Version, "withdraw"
	s.call("POST", path+"/handoff", s.admin, "", offer, 200, &ack)
	s.call("POST", path+"/accept", token, "", accept, 404, nil)
	offer["version"], offer["action"] = ack.Version, "offer"
	s.call("POST", path+"/handoff", s.admin, "", offer, 200, &ack)
	s.call("POST", path+"/accept", token, "", accept, 409, nil)
	accept["version"] = ack.Version
	key := uuid.NewString()
	s.call("POST", path+"/accept", token, key, accept, 200, &ack)
	s.call("POST", path+"/accept", token, key, accept, 200, nil)
	s.call("GET", inbox, token, "", nil, 200, &pending)
	require.Empty(t, pending.Items)
	s.call("GET", path, token, "", nil, 200, &o)
	require.Equal(t, expires, o.ExpiresAt)
	require.Equal(t, next.ID, o.StaffActorID)
	require.Equal(t, ack.Version, o.Version)
	s.call("POST", path+"/confirm", token, "", map[string]any{"version": o.Version, "test_tender": "cash", "shift_id": shift.ID, "expected_amount_kopecks": price.Amount}, 200, &o)
	ticket := o.TicketURL
	s.call("GET", shifts+"/"+shift.ID, token, "", nil, 200, &shift)
	correction := "/api/v1/admin/orders/" + o.ID + "/tender-correction"
	in := map[string]any{"version": o.Version, "shift_id": shift.ID, "shift_version": shift.Version, "test_tender": "card", "expected_amount_kopecks": price.Amount, "reason": "   "}
	s.call("POST", correction, token, "", in, 403, nil)
	s.call("POST", correction, s.admin, "", in, 400, nil)
	in["reason"] = "Ошибочно указаны наличные"
	in["shift_version"] = shift.Version - 1
	s.call("POST", correction, s.admin, "", in, 409, nil)
	in["shift_version"] = shift.Version
	key = uuid.NewString()
	s.call("POST", correction, s.admin, key, in, 200, &shift)
	s.call("POST", correction, s.admin, key, in, 200, nil)
	require.EqualValues(t, 500, shift.Expected)
	require.Equal(t, price.Amount, shift.Card)
	require.EqualValues(t, 1, shift.Count)
	s.call("GET", path, token, "", nil, 200, &o)
	require.True(t, ticket != "" && ticket == o.TicketURL)
	var n int
	require.NoError(t, s.db.QueryRow(context.Background(), "SELECT count(*) FROM order_history WHERE order_id=$1 AND action='order.tender_corrected' AND details->>'previous_tender'='cash' AND details->>'test_tender'='card'", o.ID).Scan(&n))
	require.Equal(t, 1, n)
	require.NoError(t, s.db.QueryRow(context.Background(), "SELECT count(*) FROM audit WHERE entity_id=$1 AND action='order.tender_corrected' AND after_value->>'reason'=$2", o.ID, in["reason"]).Scan(&n))
	require.Equal(t, 1, n)
	var preview struct{ Method string }
	s.call("POST", "/api/v1/admin/orders/"+o.ID+"/refund-preview", s.admin, "", map[string]any{"version": o.Version}, 200, &preview)
	require.Equal(t, "card", preview.Method)
	s.call("POST", shifts+"/"+shift.ID+"/close", token, "", map[string]any{"version": shift.Version, "actual_kopecks": 500}, 200, &shift)
	in["test_tender"], in["version"], in["shift_version"] = "cash", o.Version, shift.Version
	s.call("POST", correction, s.admin, "", in, 409, nil)
	s.call("PATCH", fmt.Sprintf("%s/%s", employees, next.ID), s.admin, "", map[string]any{"version": next.Version, "active": false}, 200, nil)
}

func TestTenderCorrectionAfterRefunds(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	const holds = "/api/v1/admin/cashier/holds"
	var sh shiftView
	open := func() {
		s.call("POST", shifts, s.admin, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0}, 201, &sh)
	}
	refresh := func() { s.call("GET", shifts+"/"+sh.ID, s.admin, "", nil, 200, &sh) }
	closeShift := func() {
		refresh()
		s.call("POST", shifts+"/"+sh.ID+"/close", s.admin, "", map[string]any{"version": sh.Version, "actual_kopecks": sh.Expected}, 200, nil)
	}
	sell := func(n int) staffOrderView {
		sel := s.find(d.ID, n)
		var price quote
		s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
		var o staffOrderView
		s.call("POST", holds, s.admin, "", map[string]any{"selection": sel, "buyer": map[string]string{"name": "Тест", "phone": "+79000000043"}, "expected_amount_kopecks": price.Amount}, 201, &o)
		s.call("POST", holds+"/"+o.ID+"/confirm", s.admin, "", map[string]any{"version": o.Version, "shift_id": sh.ID, "test_tender": "cash", "expected_amount_kopecks": price.Amount}, 200, &o)
		return o
	}
	refund := func(o staffOrderView, want int) int64 {
		path := "/api/v1/admin/orders/" + o.ID + "/refund"
		in := map[string]any{"version": o.Version, "seat_indices": []int{1}}
		var p struct {
			Amount int64 `json:"refund_kopecks"`
		}
		s.call("POST", path+"-preview", s.admin, "", in, 200, &p)
		in["expected_amount_kopecks"], in["shift_id"] = p.Amount, sh.ID
		s.call("POST", path, s.admin, "", in, want, nil)
		return p.Amount
	}
	open()
	previous := sell(1)
	closeShift()
	open()
	refund(previous, 409)
	refresh()
	require.Zero(t, sh.Count)
	current := sell(2)
	returned := refund(previous, 200)
	refresh()
	require.Equal(t, current.Amount-returned, sh.Expected)
	check := func(code string) {
		var res struct{ Error struct{ Code string } }
		s.call("POST", "/api/v1/admin/orders/"+current.ID+"/tender-correction", s.admin, "", map[string]any{"version": current.Version, "shift_version": sh.Version, "shift_id": sh.ID, "test_tender": "card", "expected_amount_kopecks": current.Amount, "reason": "Проверка ограничения"}, 409, &res)
		require.Equal(t, code, res.Error.Code)
	}
	check("insufficient_cash")
	partial := refund(current, 200)
	refresh()
	require.Equal(t, current.Amount-returned-partial, sh.Expected)
	require.Zero(t, sh.Card)
	require.EqualValues(t, 3, sh.Count)
	s.call("GET", holds+"/"+current.ID, s.admin, "", nil, 200, &current)
	check("tender_unavailable")
	closeShift()
}
