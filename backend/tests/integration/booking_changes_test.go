package integration

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const batch = "/api/v1/admin/booking-changes/"

type changePreview struct {
	Hash    string `json:"preview_hash"`
	Can     bool   `json:"can_apply"`
	Changed int    `json:"changed_departments"`
	Items   []struct {
		Active    int      `json:"active_orders"`
		Conflicts int      `json:"conflict_count"`
		Missing   []string `json:"unpriced_dates"`
	}
}

func inspectBatch(s *suite, in map[string]any) changePreview {
	s.t.Helper()
	delete(in, "preview_hash")
	var p changePreview
	s.call("POST", batch+"preview", s.admin, "", in, 200, &p)
	require.Len(s.t, p.Hash, 64)
	in["preview_hash"] = p.Hash
	return p
}

func TestBookingChanges(t *testing.T) {
	s := newSuite(t)
	s.login()
	a := reviewDepartment(s, "session")
	b := reviewDepartment(s, "session")
	sel := s.find(a.ID, 1)
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	date := sel.StartsAt.In(zone).Format(time.DateOnly)
	end := sel.StartsAt.In(zone).AddDate(0, 0, 1).Format(time.DateOnly)
	ids := []string{a.ID, b.ID}
	future := sel.StartsAt.In(zone).AddDate(0, 0, 95).Format(time.DateOnly)
	longSlot := []map[string]string{{"start": "10:00", "end": "12:00", "gender": "mixed"}}
	gap := map[string]any{"department_ids": ids, "days": []any{map[string]any{"date": future, "slots": longSlot}}}
	blocked := inspectBatch(s, gap)
	require.False(t, blocked.Can)
	for _, row := range blocked.Items {
		require.Equal(t, []string{future}, row.Missing)
	}
	s.call("POST", batch+"apply", s.admin, "", gap, 409, nil)
	holiday := map[string]any{"department_ids": ids, "days": []any{map[string]any{"date": date, "day_type": "holiday", "slots": []any{}}}}
	p := inspectBatch(s, holiday)
	require.True(t, p.Can)
	require.Equal(t, 2, p.Changed)
	c := s.create(sel)
	held := s.hold(c)
	s.call("POST", batch+"apply", s.admin, "", holiday, 409, nil)
	p = inspectBatch(s, holiday)
	require.False(t, p.Can)
	require.Equal(t, 1, p.Items[0].Conflicts)
	require.Zero(t, p.Items[1].Conflicts)
	s.call("POST", batch+"apply", s.admin, "", holiday, 409, nil)
	second := s.find(b.ID, 1)
	require.True(t, second.StartsAt.Equal(sel.StartsAt))
	prices := map[string]any{"department_ids": ids, "price_change": map[string]any{"valid_from": date, "valid_until": end, "basis_points": 1250, "fields": []string{"adult"}}}
	p = inspectBatch(s, prices)
	require.True(t, p.Can)
	require.Equal(t, 1, p.Items[0].Active)
	type response struct {
		code int
		key  string
		err  error
	}
	start := make(chan struct{})
	done := make(chan response, 2)
	for range 2 {
		go func() {
			<-start
			key := uuid.NewString()
			code, _, err := s.raw("POST", batch+"apply", s.admin, key, prices)
			done <- response{code, key, err}
		}()
	}
	close(start)
	x, y := <-done, <-done
	require.NoError(t, x.err)
	require.NoError(t, y.err)
	require.ElementsMatch(t, []int{200, 409}, []int{x.code, y.code})
	if x.code != 200 {
		x = y
	}
	s.call("POST", batch+"apply", s.admin, x.key, prices, 200, nil)
	require.Equal(t, held.Order.Amount, s.read(c).Amount)
	var q quote
	for _, choice := range []selection{sel, second} {
		s.call("POST", "/api/v1/quotes", "", "", choice, 200, &q)
		require.EqualValues(t, 112500, q.Amount)
	}
	var attemptResult attempt
	s.call("POST", "/api/v1/orders/"+c.Order.ID+"/payments", c.Token, "", paymentBody(held, "success"), 202, &attemptResult)
	s.waitAttempt(c, attemptResult, "accepted")
	paid := s.read(c)
	require.EqualValues(t, 100000, paid.Amount)
	restore := func(dep, action string) {
		var history struct{ Items []struct{ ID, Action string } }
		s.call("GET", "/api/v1/admin/departments/"+dep+"/history", s.admin, "", nil, 200, &history)
		for _, entry := range history.Items {
			if entry.Action != action {
				continue
			}
			in := map[string]any{"department_ids": []string{dep}, "restore_before": entry.ID}
			require.True(t, inspectBatch(s, in).Can)
			s.call("POST", batch+"apply", s.admin, "", in, 200, nil)
			return
		}
		t.Fatal("missing audit entry")
	}
	restore(a.ID, "tariff.update")
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &q)
	require.Equal(t, paid.Amount, q.Amount)
	require.Equal(t, paid.TicketURL, s.read(c).TicketURL)
	ref := "/api/v1/admin/orders/" + c.Order.ID + "/refund"
	var ledger struct{ Version int }
	s.call("GET", "/api/v1/admin/orders/"+c.Order.ID, s.admin, "", nil, 200, &ledger)
	s.call("POST", ref, s.admin, "", map[string]any{"version": ledger.Version, "expected_amount_kopecks": paid.Amount}, 200, nil)
	require.True(t, inspectBatch(s, holiday).Can)
	s.call("POST", batch+"apply", s.admin, "", holiday, 200, nil)
	s.call("POST", "/api/v1/quotes", "", "", sel, 409, nil)
	restore(a.ID, "schedule.update")
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, nil)
	s.call("GET", fmt.Sprintf("/api/v1/admin/booking-coverage?bath_id=%d&days=91", a.BathID), s.admin, "", nil, 400, nil)
}

func TestBookingCopyAndPermissions(t *testing.T) {
	s := newSuite(t)
	s.login()
	src := reviewDepartment(s, "session")
	dst := reviewDepartment(s, "session")
	dstPath := "/api/v1/admin/departments/" + dst.ID + "/booking-policy"
	var cfg struct {
		Version int
		Hold    int  `json:"cash_hold_minutes"`
		Enabled bool `json:"online_sales_enabled"`
		Release int  `json:"release_before_minutes"`
	}
	s.call("GET", dstPath, s.admin, "", nil, 200, &cfg)
	s.call("PATCH", dstPath, s.admin, "", map[string]any{"version": cfg.Version, "cash_hold_minutes": 12, "online_sales_enabled": false, "sales_pause_reason": "Проверка", "release_before_minutes": 17}, 200, &cfg)
	in := map[string]any{"department_ids": []string{dst.ID}, "source_department_id": src.ID, "copy": []string{"policy", "week", "tariffs", "exceptions"}}
	require.True(t, inspectBatch(s, in).Can)
	user, password := "qa-"+uuid.NewString(), uuid.NewString()
	var e employeeView
	s.call("POST", "/api/v1/admin/employees", s.admin, "", map[string]any{"username": user, "password": password, "display_name": "Тест", "role": "manager", "bath_ids": []int{dst.BathID}}, 201, &e)
	var session struct {
		Token string `json:"access_token"`
	}
	s.call("POST", "/api/v1/admin/sessions", "", "", map[string]string{"username": user, "password": password}, 201, &session)
	s.call("POST", batch+"apply", session.Token, "", in, 404, nil)
	s.call("GET", fmt.Sprintf("/api/v1/admin/booking-coverage?bath_id=%d", src.BathID), session.Token, "", nil, 404, nil)
	s.call("GET", fmt.Sprintf("/api/v1/admin/baths/%d/readiness", src.BathID), session.Token, "", nil, 404, nil)
	s.call("GET", fmt.Sprintf("/api/v1/admin/baths/%d/readiness", dst.BathID), session.Token, "", nil, 200, nil)
	s.call("POST", batch+"apply", s.admin, "", in, 200, nil)
	s.call("GET", dstPath, s.admin, "", nil, 200, &cfg)
	require.Equal(t, 5, cfg.Hold)
	require.False(t, cfg.Enabled)
	require.Equal(t, 17, cfg.Release)
	require.False(t, inspectBatch(s, in).Can)
	s.call("PATCH", "/api/v1/admin/employees/"+e.ID, s.admin, "", map[string]any{"version": e.Version, "active": false}, 200, nil)
}
