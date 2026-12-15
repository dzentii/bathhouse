package integration

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestAgePolicyAndOvernightShift(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	template := "/api/v1/admin/departments/" + d.ID + "/booking-policy"
	var policy struct {
		Version int
		Child   int `json:"child_from_age"`
		Full    int `json:"full_from_age"`
	}
	s.call("GET", template, s.admin, "", nil, 200, &policy)
	require.Equal(t, 3, policy.Child)
	require.Equal(t, 8, policy.Full)
	s.call("PATCH", template, s.admin, "", map[string]int{"version": policy.Version, "child_from_age": 8}, 400, nil)
	s.call("PATCH", template, s.admin, "", map[string]int{"version": policy.Version, "child_from_age": 4, "full_from_age": 10}, 200, &policy)
	s.call("GET", "/api/v1/departments/"+d.ID+"/booking-config", "", "", nil, 200, &policy)
	require.Equal(t, 4, policy.Child)
	require.Equal(t, 10, policy.Full)
	sel := s.find(d.ID, 1)
	sel.Guests = []map[string]any{{"age": 18, "count": 1}, {"age": 9, "count": 1}}
	var q quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &q)
	sel.Guests[1]["age"] = 10
	s.call("POST", "/api/v1/quotes", "", "", sel, 400, nil)
	sel.Guests[1]["age"] = 9
	sel.Guests[1]["count"] = 4
	c := s.create(sel)
	s.hold(c)
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	var slots struct {
		Items []struct {
			Remaining *int       `json:"remaining_guests"`
			Resources []resource `json:"resources"`
		}
	}
	s.call("GET", "/api/v1/departments/"+d.ID+"/availability?date="+sel.StartsAt.In(zone).Format(time.DateOnly), "", "", nil, 200, &slots)
	require.Len(t, slots.Items, 1)
	require.NotNil(t, slots.Items[0].Remaining)
	require.Zero(t, *slots.Items[0].Remaining)
	for _, r := range slots.Items[0].Resources {
		require.NotEqual(t, "free", r.State)
	}
	s.call("GET", template, s.admin, "", nil, 200, &policy)
	s.call("PATCH", template, s.admin, "", map[string]int{"version": policy.Version, "max_guests": 4}, 409, nil)
	s.release(c)
	var info managedDepartment
	s.call("POST", fmt.Sprintf("/api/v1/admin/baths/%d/departments", d.BathID), s.admin, "", map[string]any{"name": "Ночная касса", "mode": "info", "active": true}, 202, &info)
	s.waitDepartment(info.ID)
	path := "/api/v1/admin/walkins/" + info.ID
	s.call("PUT", path, s.admin, "", map[string]any{"version": 0, "unit_kopecks": 10000, "child_kopecks": 4000, "duration_minutes": 60, "enabled": true, "capacity": 5, "child_from_age": 4, "full_from_age": 10}, 200, nil)
	input := map[string]any{"bath_id": d.BathID, "opening_kopecks": 500}
	var shift shiftView
	s.call("POST", shifts, s.admin, "", input, 201, &shift)
	// Keep database time untouched. Move just this synthetic shift to 23:59 local time.
	_, err = s.db.Exec(context.Background(), `UPDATE cash_shifts SET opened_at=(date_trunc('day',now() AT TIME ZONE 'Asia/Yekaterinburg')-interval '1 minute') AT TIME ZONE 'Asia/Yekaterinburg' WHERE id=$1`, shift.ID)
	require.NoError(t, err)
	s.call("POST", shifts, s.admin, "", input, 409, nil)
	sale := map[string]any{"shift_id": shift.ID, "version": 1, "test_tender": "cash", "guests": []map[string]int{{"age": 18, "count": 1}, {"age": 3, "count": 1}, {"age": 9, "count": 1}}, "expected_amount_kopecks": 14000}
	s.call("POST", path+"/sales", s.admin, "", sale, 201, nil)
	s.call("GET", shifts+"/"+shift.ID, s.admin, "", nil, 200, &shift)
	require.Equal(t, int64(14500), shift.Expected)
	require.True(t, shift.Overnight)
	require.EqualValues(t, 14000, shift.CashSales)
	overnight := fmt.Sprintf("%s?status=overnight&bath_id=%d", shifts, d.BathID)
	var page struct{ Items []shiftView }
	s.call("GET", overnight, s.admin, "", nil, 200, &page)
	require.Len(t, page.Items, 1)
	require.Equal(t, shift.ID, page.Items[0].ID)
	var result struct {
		Opened     time.Time `json:"opened_at"`
		Closed     time.Time `json:"closed_at"`
		Difference *int64    `json:"difference_kopecks"`
	}
	s.call("POST", shifts+"/"+shift.ID+"/close", s.admin, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, &result)

	require.True(t, result.Closed.After(result.Opened))
	require.NotEqual(t, result.Opened.In(zone).Format(time.DateOnly), result.Closed.In(zone).Format(time.DateOnly))
	require.NotNil(t, result.Difference)
	require.Zero(t, *result.Difference)
	s.call("GET", overnight, s.admin, "", nil, 200, &page)
	require.Empty(t, page.Items)
}

func TestScheduledAdmissionRules(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	tomorrow := s.now.In(zone).AddDate(0, 0, 1)
	base := "/api/v1/admin/departments/" + d.ID
	policy := base + "/booking-policy"
	var current struct {
		Version  int
		Schedule []map[string]any `json:"age_schedule"`
	}
	s.call("GET", policy, s.admin, "", nil, 200, &current)
	sel := s.find(d.ID, 2)
	sel.StartsAt = time.Date(tomorrow.Year(), tomorrow.Month(), tomorrow.Day(), 10, 0, 0, 0, zone)
	sel.EndsAt = sel.StartsAt.Add(time.Hour)
	sel.Guests = []map[string]any{{"age": 18, "count": 1}, {"age": 9, "count": 1}}
	c := s.create(sel)
	held := s.hold(c)
	schedule := []map[string]any{{"valid_from": tomorrow.Format(time.DateOnly), "child_from_age": 4, "full_from_age": 10, "max_minors_per_adult": 1}}
	var config struct {
		Tariffs map[string]any `json:"tariffs"`
	}
	s.call("GET", "/api/v1/departments/"+d.ID+"/booking-config", "", "", nil, 200, &config)
	var view struct {
		Compatible bool   `json:"selection_compatible"`
		Seats      int    `json:"required_seats"`
		Quote      *quote `json:"proposed_quote"`
	}
	s.call("POST", base+"/tariff-preview", s.admin, "", map[string]any{"selection": sel, "tariffs": config.Tariffs, "age_schedule": schedule}, 200, &view)
	require.False(t, view.Compatible)
	require.Equal(t, 1, view.Seats)
	require.Nil(t, view.Quote)
	s.call("PATCH", policy, s.admin, "", map[string]any{"version": current.Version, "age_schedule": append(schedule, schedule...)}, 400, nil)
	patch := map[string]any{"version": current.Version, "age_schedule": schedule}
	s.call("PATCH", policy, s.admin, "", patch, 200, &current)
	require.Len(t, current.Schedule, 1)
	s.call("PATCH", policy, s.admin, "", patch, 409, nil)
	require.Equal(t, held.Order.Quote.Hash, s.read(c).Quote.Hash)
	s.call("POST", "/api/v1/quotes", "", "", sel, 400, nil)
	sel.ResourceIDs = sel.ResourceIDs[:1]
	var q quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &q)
	require.Less(t, q.Amount, held.Order.Amount)
	sel.Guests[1]["count"] = 2
	s.call("POST", "/api/v1/quotes", "", "", sel, 400, nil)
	s.call("PATCH", policy, s.admin, "", map[string]any{"version": current.Version, "age_schedule": []any{}}, 200, nil)
	sel.Guests[1]["count"] = 1
	s.call("POST", "/api/v1/quotes", "", "", sel, 400, nil)
	s.release(c)
}
