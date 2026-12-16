package integration

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestIntegrityAndTurnover(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	sel := s.find(d.ID, 1)
	c := s.create(sel)
	h := s.hold(c)
	var a attempt
	s.call("POST", "/api/v1/orders/"+c.Order.ID+"/payments", c.Token, "", paymentBody(h, "success"), 202, &a)
	s.waitAttempt(c, a, "accepted")
	o := s.read(c)
	base := "/api/v1/admin/orders/" + o.ID
	path := "/api/v1/admin/operations/issues?order_id=" + o.ID
	type item struct {
		Code, Action string
		Version      int
	}
	check := func() []item {
		t.Helper()
		var p struct {
			Complete bool
			Scanned  int
			Items    []item
		}
		s.call("GET", path, s.admin, "", nil, 200, &p)
		require.True(t, p.Complete)
		require.Equal(t, 1, p.Scanned)
		return p.Items
	}
	require.Empty(t, check())
	change := func(sql string) {
		t.Helper()
		tag, err := s.db.Exec(context.Background(), sql, o.ID)
		require.NoError(t, err)
		require.EqualValues(t, 1, tag.RowsAffected())
	}
	// Corrupt only this synthetic checkout. Each independent fault must be
	// visible to staff without offering an automatic financial correction.
	for _, fault := range []struct{ code, apply, restore string }{
		{"ticket_mismatch", "UPDATE orders SET ticket_generation=ticket_generation+1 WHERE id=$1", "UPDATE orders SET ticket_generation=ticket_generation-1 WHERE id=$1"},
		{"payment_mismatch", "UPDATE payment_decisions SET amount_kopecks=amount_kopecks+1 WHERE order_id=$1 AND status='accepted'", "UPDATE payment_decisions SET amount_kopecks=amount_kopecks-1 WHERE order_id=$1 AND status='accepted'"},
		{"allocation_mismatch", "UPDATE allocations SET active=false WHERE order_id=$1", "UPDATE allocations SET active=true WHERE order_id=$1"},
	} {
		func() {
			change(fault.apply)
			defer change(fault.restore)
			items := check()
			require.Len(t, items, 1)
			require.Equal(t, fault.code, items[0].Code)
			require.Equal(t, "review", items[0].Action)
		}()
		require.Empty(t, check())
	}
	s.call("GET", path+"&limit=101", s.admin, "", nil, 400, nil)
	s.call("GET", path+"&scope=shifts", s.admin, "", nil, 400, nil)
	var v struct{ Version int }
	s.call("GET", base, s.admin, "", nil, 200, &v)
	body := map[string]any{"version": v.Version, "action": "release_stale", "reason": "Проверка занятых мест"}
	s.call("POST", base+"/recover", s.admin, uuid.NewString(), body, 409, nil)
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	q := fmt.Sprintf("?from=%s&to=%s&department_id=%s", time.Now().In(zone).AddDate(0, 0, -1).Format(time.DateOnly), sel.StartsAt.In(zone).Format(time.DateOnly), d.ID)
	const reports = "/api/v1/admin/reports/"
	report := func(net int64, guests int) {
		t.Helper()
		var r struct {
			Performance struct {
				Turnover struct {
					Net   int64 `json:"net_kopecks"`
					Gross int64 `json:"gross_kopecks"`
					Web   int64 `json:"web_net_kopecks"`
				}
				Attendance struct {
					Expected int `json:"expected_guests"`
				}
			}
		}
		s.call("GET", reports+"period"+q, s.admin, "", nil, 200, &r)
		require.EqualValues(t, o.Amount, r.Performance.Turnover.Gross)
		require.EqualValues(t, net, r.Performance.Turnover.Net)
		require.EqualValues(t, net, r.Performance.Turnover.Web)
		require.Equal(t, guests, r.Performance.Attendance.Expected)
	}
	report(int64(o.Amount), 1)
	var saved struct{ ID string }
	s.call("POST", reports+"snapshots", s.admin, uuid.NewString(), map[string]any{
		"from": time.Now().In(zone).AddDate(0, 0, -1).Format(time.DateOnly),
		"to":   sel.StartsAt.In(zone).Format(time.DateOnly), "department_id": d.ID,
	}, 201, &saved)
	s.call("POST", base+"/refund", s.admin, "", map[string]any{"version": v.Version, "expected_amount_kopecks": o.Amount}, 200, nil)
	report(0, 0)
	var frozen struct {
		Report struct {
			Performance struct {
				Turnover struct {
					Net int64 `json:"net_kopecks"`
				}
				Attendance struct {
					Expected int `json:"expected_guests"`
				}
			}
		}
	}
	s.call("GET", reports+"snapshots/"+saved.ID, s.admin, "", nil, 200, &frozen)
	require.EqualValues(t, o.Amount, frozen.Report.Performance.Turnover.Net)
	require.Equal(t, 1, frozen.Report.Performance.Attendance.Expected)
	csv := string(s.callBytes("GET", reports+"accounting.csv"+q, s.admin, "", nil, 200))
	require.Contains(t, csv, o.ID)
	require.Empty(t, check())
	change("UPDATE allocations SET active=true WHERE order_id=$1")
	items := check()
	require.Len(t, items, 1)
	require.Equal(t, "allocation_mismatch", items[0].Code)
	require.Equal(t, "release_stale", items[0].Action)
	body["version"] = items[0].Version
	key := uuid.NewString()
	s.call("POST", base+"/recover", s.admin, key, body, 200, nil)
	s.call("POST", base+"/recover", s.admin, key, body, 200, nil)
	s.call("POST", base+"/recover", s.admin, uuid.NewString(), body, 409, nil)
	require.Empty(t, check())
	change("UPDATE orders SET refunded_kopecks=0 WHERE id=$1")

	require.Contains(t, fmt.Sprint(check()), "refund_mismatch")
	change("UPDATE orders SET refunded_kopecks=amount_kopecks WHERE id=$1")
	s.create(sel)
	type page struct {
		Items   []item
		Next    string `json:"next_after_id"`
		Scanned int
	}
	var first, second page
	list := "/api/v1/admin/operations/issues?limit=1&department_id=" + d.ID
	s.call("GET", list, s.admin, "", nil, 200, &first)
	require.Empty(t, first.Items)
	require.NotEmpty(t, first.Next)
	s.call("GET", list+"&after_id="+first.Next, s.admin, "", nil, 200, &second)
	require.Empty(t, second.Items)
	require.Empty(t, second.Next)
	require.Equal(t, 2, first.Scanned+second.Scanned)
}
