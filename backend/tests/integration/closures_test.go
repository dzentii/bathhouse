package integration

import (
	"context"
	"fmt"
	"net/url"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const closures = "/api/v1/admin/closures"

type closurePreview struct {
	Hash   string `json:"preview_hash"`
	Total  int64  `json:"refund_kopecks"`
	Inside int    `json:"inside_guests"`
	Items  []struct {
		ID    string `json:"order_id"`
		Seats []int  `json:"seat_indices"`
		State string
	}
}

func previewClosure(s *suite, in map[string]any) closurePreview {
	s.t.Helper()
	delete(in, "preview_hash")
	var p closurePreview
	s.call("POST", closures+"/preview", s.admin, "", in, 200, &p)
	require.Len(s.t, p.Hash, 64)
	in["preview_hash"] = p.Hash
	return p
}
func confirmClosure(s *suite, in map[string]any) string {
	s.t.Helper()
	var result struct {
		ID string `json:"closure_id"`
	}
	k := uuid.NewString()
	s.call("POST", closures, s.admin, k, in, 201, &result)
	require.NotEmpty(s.t, result.ID)
	s.call("POST", closures, s.admin, k, in, 201, nil)
	s.call("POST", closures, s.admin, "", in, 409, nil)
	return closures + "/" + result.ID
}
func TestClosureSessionAndFamily(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	sel := s.find(d.ID, 2)
	sel.Guests = []map[string]any{{"age": 30, "count": 2}, {"age": 6, "count": 1}}
	in := map[string]any{"bath_id": d.BathID, "department_id": d.ID, "starts_at": sel.StartsAt, "ends_at": sel.EndsAt, "public_reason": "Авария", "mode": "session"}
	previewClosure(s, in)
	c := s.create(sel)
	h := s.hold(c)
	s.call("POST", closures, s.admin, "", in, 409, nil)
	var a attempt
	s.call("POST", "/api/v1/orders/"+c.Order.ID+"/payments", c.Token, "", paymentBody(h, "success"), 202, &a)
	s.waitAttempt(c, a, "accepted")
	o := s.read(c)
	u, err := url.Parse(o.TicketURL)
	require.NoError(t, err)
	var ticket struct {
		Seats []struct {
			Code     string `json:"verification_code"`
			Resource string `json:"resource_id"`
		} `json:"seat_passes"`
	}
	s.call("GET", u.Path, "", "", nil, 200, &ticket)
	require.Len(t, ticket.Seats, 2)
	in["resource_id"] = ticket.Seats[0].Resource
	p := previewClosure(s, in)
	require.Len(t, p.Items, 1)
	require.Equal(t, []int{1}, p.Items[0].Seats)
	require.Positive(t, p.Total)
	require.Less(t, p.Total, o.Amount)
	path := confirmClosure(s, in)
	s.call("POST", "/api/v1/admin/tickets/verify", s.admin, "", map[string]string{"code": ticket.Seats[0].Code}, 404, nil)
	s.call("POST", "/api/v1/admin/tickets/verify", s.admin, "", map[string]string{"code": ticket.Seats[1].Code}, 200, nil)
	s.call("GET", u.Path+"/pdf", "", "", nil, 200, nil)
	s.call("POST", "/api/v1/quotes", "", "", sel, 409, nil)
	var contacts struct{ Items []map[string]any }
	s.call("GET", path+"/orders?filter=contact", s.admin, "", nil, 200, &contacts)
	require.Len(t, contacts.Items, 1)
	require.NotEmpty(t, contacts.Items[0]["phone"])
	note := path + "/orders/" + o.ID + "/contact"
	s.call("POST", note, s.admin, "", map[string]any{"version": 1, "contact": "retry"}, 200, nil)
	s.call("POST", note, s.admin, "", map[string]any{"version": 1, "contact": "reached"}, 409, nil)
	s.call("POST", note, s.admin, "", map[string]any{"version": 2, "contact": "reached"}, 200, nil)
	s.call("GET", path+"/orders?filter=contact", s.admin, "", nil, 200, &contacts)
	require.Empty(t, contacts.Items)
	delete(in, "resource_id")
	remaining := previewClosure(s, in)
	require.Equal(t, o.Amount, p.Total+remaining.Total)
	confirmClosure(s, in)
	s.call("GET", u.Path, "", "", nil, 404, nil)
	var refunded int64
	require.NoError(t, s.db.QueryRow(context.Background(), "SELECT sum(amount_kopecks) FROM test_refunds WHERE order_id=$1 AND reason='facility_closure' AND withheld_kopecks=0", o.ID).Scan(&refunded))
	require.Equal(t, o.Amount, refunded)
}

func TestClosurePauseAndDeposit(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "sauna")
	setDeposit(s, d.ID, 50)
	sel := s.find(d.ID, 1)
	in := map[string]any{"bath_id": d.BathID, "mode": "pause", "starts_at": sel.StartsAt, "ends_at": sel.EndsAt, "public_reason": "Ремонт"}
	draft := s.create(sel)
	previewClosure(s, in)
	path := confirmClosure(s, in)
	s.call("POST", "/api/v1/orders/"+draft.Order.ID+"/hold", draft.Token, "", map[string]any{}, 409, nil)
	s.call("GET", fmt.Sprintf("/api/v1/closures?bath_id=%d", d.BathID), "", "", nil, 200, nil)
	s.call("POST", path+"/resume", s.admin, "", map[string]any{"version": 1, "reason": "Работы завершены"}, 200, nil)
	h := s.hold(draft)
	body := paymentBody(h, "success")
	body["part"] = "deposit"
	body["amount_kopecks"] = h.Order.Quote.Deposit
	var a attempt
	s.call("POST", "/api/v1/orders/"+draft.Order.ID+"/payments", draft.Token, "", body, 202, &a)
	s.waitAttempt(draft, a, "accepted")
	in["mode"] = "cancel"
	p := previewClosure(s, in)
	require.Equal(t, h.Order.Quote.Deposit, p.Total)
	confirmClosure(s, in)
	o := s.read(draft)
	require.Empty(t, o.TicketURL)
	var held, paid int64
	require.NoError(t, s.db.QueryRow(context.Background(), "SELECT withheld_kopecks,amount_kopecks FROM test_refunds WHERE order_id=$1", o.ID).Scan(&held, &paid))
	require.Zero(t, held)
	require.Equal(t, p.Total, paid)
}

func TestClosureEmergencyExit(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	var info managedDepartment
	s.call("POST", fmt.Sprintf("/api/v1/admin/baths/%d/departments", d.BathID), s.admin, "", map[string]any{"name": "Приём", "mode": "info", "active": true}, 202, &info)
	s.waitDepartment(info.ID)
	path := "/api/v1/admin/walkins/" + info.ID
	s.call("PUT", path, s.admin, "", map[string]any{"version": 0, "unit_kopecks": 10000, "duration_minutes": 60, "enabled": true, "capacity": 5}, 200, nil)
	var sh shiftView
	s.call("POST", shifts, s.admin, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0}, 201, &sh)
	sale := map[string]any{"shift_id": sh.ID, "version": 1, "test_tender": "cash", "guests": []map[string]int{{"age": 30, "count": 1}}, "expected_amount_kopecks": 10000}
	var o staffOrderView
	s.call("POST", path+"/sales", s.admin, "", sale, 201, &o)
	u, err := url.Parse(o.TicketURL)
	require.NoError(t, err)
	var ticket struct {
		Code     string `json:"verification_code"`
		Resource string `json:"resource_id"`
	}
	s.call("GET", u.Path, "", "", nil, 200, &ticket)
	const visit = "/api/v1/admin/tickets/visit"
	scan := map[string]any{"bath_id": d.BathID, "department_id": info.ID, "code": ticket.Code, "action": "enter"}
	s.call("POST", visit, s.admin, "", scan, 200, nil)
	in := map[string]any{"bath_id": d.BathID, "mode": "cancel", "starts_at": time.Now().UTC().Truncate(time.Second).Add(-time.Minute), "ends_at": time.Now().UTC().Truncate(time.Second).Add(time.Hour), "public_reason": "Отключение воды"}
	p := previewClosure(s, in)
	require.Equal(t, 1, p.Inside)
	require.EqualValues(t, 10000, p.Total)
	cl := confirmClosure(s, in)
	s.call("POST", path+"/sales", s.admin, "", sale, 409, nil)
	s.call("GET", u.Path, "", "", nil, 404, nil)
	s.call("POST", visit, s.admin, "", scan, 404, nil)
	var inside struct{ Items []map[string]any }
	s.call("GET", cl+"/orders?filter=inside", s.admin, "", nil, 200, &inside)
	require.Len(t, inside.Items, 1)
	scan["action"] = "exit"
	s.call("POST", visit, s.admin, "", scan, 200, nil)
	s.call("GET", cl+"/orders?filter=inside", s.admin, "", nil, 200, &inside)
	require.Empty(t, inside.Items)
	settle := cl + "/orders/" + o.ID + "/settle"
	req := map[string]any{"version": 1, "shift_id": sh.ID, "expected_amount_kopecks": 10000}
	k := uuid.NewString()
	s.call("POST", settle, s.admin, k, req, 200, nil)
	s.call("POST", settle, s.admin, k, req, 200, nil)
	s.call("POST", settle, s.admin, "", req, 409, nil)
	s.call("GET", shifts+"/"+sh.ID, s.admin, "", nil, 200, &sh)
	require.Zero(t, sh.Expected)
	require.EqualValues(t, 2, sh.Count)
	s.call("POST", shifts+"/"+sh.ID+"/close", s.admin, "", map[string]any{"version": sh.Version, "actual_kopecks": 0}, 200, nil)
}

func TestClosureAtomicRetry(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	first := s.find(d.ID, 1)
	c := s.create(first)
	h := s.hold(c)
	var attemptResult attempt
	s.call("POST", "/api/v1/orders/"+c.Order.ID+"/payments", c.Token, "", paymentBody(h, "success"), 202, &attemptResult)
	s.waitAttempt(c, attemptResult, "accepted")
	other := s.find(d.ID, 1)
	var manual staffOrderView
	s.call("POST", "/api/v1/admin/orders/staff-bookings", s.admin, "", map[string]any{"selection": other, "buyer": map[string]string{"name": "Тест", "phone": "+79000000043"}, "channel": "phone", "expected_amount_kopecks": h.Order.Amount}, 201, &manual)
	last := s.find(d.ID, 1)
	unpaid := s.create(last)
	s.hold(unpaid)
	in := map[string]any{"bath_id": d.BathID, "mode": "cancel", "starts_at": first.StartsAt, "ends_at": last.EndsAt, "public_reason": "Аварийный ремонт"}
	s.call("POST", closures+"/preview", "", "", in, 401, nil)
	p := previewClosure(s, in)
	require.Len(t, p.Items, 3)
	require.Equal(t, h.Order.Amount, p.Total)
	// Simulate inconsistent seat ownership only in this test bath. No partial
	// cancellations, incident, or refund may survive the failed commit.
	ctx := context.Background()
	setAllocation := func(active bool) {
		tag, err := s.db.Exec(ctx, "UPDATE allocations SET active=$2 WHERE order_id=$1", c.Order.ID, active)
		require.NoError(t, err)
		require.EqualValues(t, 1, tag.RowsAffected())
	}
	setAllocation(false)
	key := uuid.NewString()
	s.call("POST", closures, s.admin, key, in, 409, nil)
	var count int
	require.NoError(t, s.db.QueryRow(ctx, "SELECT count(*) FROM closures WHERE bath_id=$1", d.BathID).Scan(&count))
	require.Zero(t, count)
	require.Equal(t, "held", s.read(unpaid).Status)
	s.call("GET", "/api/v1/admin/orders/"+manual.ID, s.admin, "", nil, 200, &manual)
	require.Equal(t, "confirmed", manual.Status)
	setAllocation(true)
	type outcome struct {
		code int
		err  error
	}
	start := make(chan struct{})
	replies := make(chan outcome, 2)
	for _, k := range []string{key, uuid.NewString()} {
		go func() {
			<-start
			code, _, err := s.raw("POST", closures, s.admin, k, in)
			replies <- outcome{code, err}
		}()
	}
	close(start)
	a, b := <-replies, <-replies
	require.NoError(t, a.err)
	require.NoError(t, b.err)
	require.ElementsMatch(t, []int{201, 409}, []int{a.code, b.code})
	require.Equal(t, "released", s.read(unpaid).Status)
	s.call("GET", "/api/v1/admin/orders/"+manual.ID, s.admin, "", nil, 200, &manual)
	require.Equal(t, "released", manual.Status)
	require.NoError(t, s.db.QueryRow(ctx, "SELECT count(*) FROM test_refunds WHERE order_id=$1", c.Order.ID).Scan(&count))
	require.Equal(t, 1, count)
}

func TestClosureScheduleAndPermissions(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	login := func(role string, bath int) string {
		username, password := "qa-"+uuid.NewString(), uuid.NewString()
		var e employeeView
		s.call("POST", "/api/v1/admin/employees", s.admin, "", map[string]any{"username": username, "password": password, "role": role, "display_name": "Тест", "bath_ids": []int{bath}}, 201, &e)
		t.Cleanup(func() {
			s.call("PATCH", "/api/v1/admin/employees/"+e.ID, s.admin, "", map[string]any{"version": e.Version, "active": false}, 200, nil)
		})
		var session struct {
			Token string `json:"access_token"`
		}
		s.call("POST", "/api/v1/admin/sessions", "", "", map[string]string{"username": username, "password": password}, 201, &session)
		return session.Token
	}
	other := login("admin", 1)
	cashier := login("cashier", int(d.BathID))
	sel := s.find(d.ID, 1)
	in := map[string]any{"bath_id": d.BathID, "mode": "pause", "starts_at": sel.StartsAt, "ends_at": sel.EndsAt, "public_reason": "Плановые работы"}
	s.call("POST", closures+"/preview", other, "", in, 404, nil)
	s.call("POST", closures+"/preview", cashier, "", in, 403, nil)
	previewClosure(s, in)
	first := confirmClosure(s, in)
	s.call("GET", first+"/orders", other, "", nil, 404, nil)
	s.call("POST", first+"/resume", cashier, "", map[string]any{"version": 1, "reason": "Отмена"}, 403, nil)
	in["department_id"] = d.ID
	previewClosure(s, in)
	second := confirmClosure(s, in)
	var notices struct{ Items []map[string]any }
	public := fmt.Sprintf("/api/v1/closures?bath_id=%d&department_id=%s", d.BathID, d.ID)
	s.call("GET", public, "", "", nil, 200, &notices)
	require.Len(t, notices.Items, 2)
	for _, n := range notices.Items {
		require.Len(t, n, 7)
		require.NotContains(t, n, "actor_id")
		require.NotContains(t, n, "closure_id")
	}
	s.call("POST", first+"/resume", s.admin, "", map[string]any{"version": 1, "reason": "Устранено"}, 200, nil)
	s.call("POST", "/api/v1/quotes", "", "", sel, 409, nil)
	var availability struct {
		Items []struct{ Resources []resource }
	}
	date := sel.StartsAt.In(time.FixedZone("YEKT", 5*3600)).Format(time.DateOnly)
	s.call("GET", "/api/v1/departments/"+d.ID+"/availability?date="+date, "", "", nil, 200, &availability)
	require.NotEmpty(t, availability.Items)
	for _, r := range availability.Items[0].Resources {
		require.Equal(t, "blocked", r.State)
	}
	// End only the temporary test window. The application must reopen without a scheduler.
	_, err := s.db.Exec(context.Background(), "UPDATE closures SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 minute' WHERE id=$1", second[len(closures)+1:])
	require.NoError(t, err)
	s.call("GET", public, "", "", nil, 200, &notices)
	require.Empty(t, notices.Items)
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, nil)
	c := s.create(sel)
	s.hold(c)
	in["mode"] = "session"
	previewClosure(s, in)
	incident := confirmClosure(s, in)
	s.call("GET", incident+"/orders", cashier, "", nil, 200, &notices)
	require.Empty(t, notices.Items)
	s.call("GET", incident+"/orders", other, "", nil, 404, nil)
}
