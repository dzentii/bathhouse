package integration

import (
	"context"
	"github.com/stretchr/testify/require"
	"testing"
	"time"
)

func TestManualSaunaDeadline(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "sauna")
	admin := s.loginAtBath(int(d.BathID), "admin")
	cashier := s.loginAtBath(int(d.BathID), "cashier")
	sel := s.find(d.ID, 1)
	loc, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	n := s.now.In(loc)
	day := time.Date(n.Year(), n.Month(), n.Day(), 0, 0, 0, 0, loc)
	sel.StartsAt = day.AddDate(0, 0, 2).Add(13 * time.Hour)
	sel.EndsAt = sel.StartsAt.Add(time.Hour)
	var price quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
	const base = "/api/v1/admin/orders/"
	reserve := func(channel string, want time.Time) staffOrderView {
		var o staffOrderView
		s.call("POST", base+"staff-bookings", admin, "", map[string]any{"selection": sel, "buyer": map[string]string{"name": "Иван", "phone": "+79000000011"}, "channel": channel, "expected_amount_kopecks": price.Amount}, 201, &o)
		require.Equal(t, "held", o.Status)
		require.Empty(t, o.TicketURL)
		require.NotNil(t, o.ExpiresAt)
		require.True(t, o.ExpiresAt.Equal(want), o.ExpiresAt)
		return o
	}
	o := reserve("phone", day.AddDate(0, 0, 1))
	path := base + o.ID
	_, err = s.db.Exec(context.Background(), "UPDATE orders SET held_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", o.ID)
	require.NoError(t, err)
	s.call("GET", path+"/checkout", cashier, "", nil, 404, nil)
	s.call("GET", path, admin, "", nil, 200, &o)
	require.Equal(t, "expired", o.Status)
	o = reserve("front_desk", day.AddDate(0, 0, 1))
	path = base + o.ID
	sel.StartsAt = sel.StartsAt.AddDate(0, 0, 5)
	sel.EndsAt = sel.EndsAt.AddDate(0, 0, 5)
	placement := map[string]any{"resource_ids": sel.ResourceIDs, "starts_at": sel.StartsAt, "ends_at": sel.EndsAt, "expected_amount_kopecks": price.Amount}
	var moved staffOrderView
	s.call("POST", path+"/reschedule", admin, "", map[string]any{"version": o.Version, "reason": "Просьба гостя", "placement": placement}, 200, &moved)
	require.Equal(t, o.ExpiresAt, moved.ExpiresAt)
	s.call("POST", path+"/cancel", admin, "", map[string]any{"version": moved.Version, "reason": "Гость передумал"}, 200, nil)
	o = reserve("phone", day.AddDate(0, 0, 3))
	path = base + o.ID
	var info order
	s.call("GET", path+"/checkout", cashier, "", nil, 200, &info)
	require.Equal(t, o.ExpiresAt, info.ExpiresAt)
	var shift shiftView
	s.call("POST", shifts, cashier, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0}, 201, &shift)
	var paid staffOrderView
	s.call("POST", path+"/checkout", cashier, "", map[string]any{"version": o.Version, "test_tender": "cash", "shift_id": shift.ID, "expected_amount_kopecks": price.Amount}, 200, &paid)
	require.Equal(t, "confirmed", paid.Status)
	require.NotEmpty(t, paid.TicketURL)
	require.Nil(t, paid.ExpiresAt)
	s.call("GET", shifts+"/"+shift.ID, cashier, "", nil, 200, &shift)
	s.call("POST", shifts+"/"+shift.ID+"/close", cashier, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, nil)
}
