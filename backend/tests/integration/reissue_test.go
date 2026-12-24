package integration

import (
	"bytes"
	"context"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestReissueAndAttendance(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	sel := s.find(d.ID, 2)
	sel.Guests = []map[string]any{{"age": 30, "count": 2}, {"age": 6, "count": 1}}
	c := s.create(sel)
	h := s.hold(c)
	path := "/api/v1/orders/" + c.Order.ID
	reissue := path + "/reissue-ticket"
	const verify = "/api/v1/admin/tickets/verify"
	const lookup = "/api/v1/admin/tickets/lookup"
	const visit = "/api/v1/admin/tickets/visit"
	var o staffOrderView
	s.call("GET", path, c.Token, "", nil, 200, &o)
	s.call("POST", reissue, c.Token, "", map[string]any{"version": o.Version}, 409, nil)
	var a attempt
	s.call("POST", path+"/payments", c.Token, "", paymentBody(h, "success"), 202, &a)
	s.waitAttempt(c, a, "accepted")
	s.call("GET", path, c.Token, "", nil, 200, &o)
	old, err := url.Parse(o.TicketURL)
	require.NoError(t, err)
	type pass struct {
		QR     string `json:"verification_code"`
		Manual string `json:"manual_code"`
	}
	type ticket struct {
		pass
		Seats []pass `json:"seat_passes"`
	}
	var first, second ticket

	s.call("GET", old.Path, "", "", nil, 200, &first)
	before := s.callBytes("GET", old.Path+"/pdf", "", "", nil, 200)
	require.Len(t, first.Seats, 2)
	req := map[string]any{"version": o.Version}
	s.call("POST", reissue, strings.Repeat("0", 64), "", req, 404, nil)
	type reply struct {
		key    string
		status int
		err    error
	}
	replies := make(chan reply, 2)
	for range 2 {
		go func() {
			k := uuid.NewString()
			code, _, e := s.raw("POST", reissue, c.Token, k, req)
			replies <- reply{k, code, e}
		}()
	}
	var key string
	var statuses []int
	for range 2 {
		res := <-replies
		require.NoError(t, res.err)
		statuses = append(statuses, res.status)
		if res.status == 200 {
			key = res.key
		}
	}
	require.ElementsMatch(t, []int{200, 409}, statuses)
	s.call("GET", path, c.Token, "", nil, 200, &o)
	var replay staffOrderView
	s.call("POST", reissue, c.Token, key, req, 200, &replay)
	require.True(t, replay.TicketURL == o.TicketURL)
	s.call("POST", reissue, c.Token, "", req, 409, nil)
	u, err := url.Parse(o.TicketURL)
	require.NoError(t, err)
	s.call("GET", old.Path, "", "", nil, 404, nil)
	s.call("GET", old.Path+"/pdf", "", "", nil, 404, nil)
	s.call("GET", u.Path, "", "", nil, 200, &second)
	after := s.callBytes("GET", u.Path+"/pdf", "", "", nil, 200)
	require.False(t, bytes.Equal(before, after))
	require.Len(t, second.Seats, 2)
	scan := map[string]any{"bath_id": d.BathID, "department_id": d.ID}
	for _, code := range []string{first.QR, first.Manual, first.Seats[0].QR, first.Seats[0].Manual} {
		require.NotEmpty(t, code)
		scan["code"] = code
		s.call("POST", verify, s.admin, "", scan, 404, nil)
	}
	scan["code"] = second.Seats[0].QR
	s.call("POST", verify, s.admin, "", scan, 200, nil)
	manual := strings.ToLower(second.Seats[0].Manual)
	require.Len(t, manual, 24)
	scan["code"] = manual[:6] + "-" + manual[6:]
	scan["department_id"] = "wrong"
	s.call("POST", verify, s.admin, "", scan, 404, nil)
	scan["department_id"] = d.ID
	s.call("POST", verify, s.admin, "", scan, 200, nil)
	query := map[string]any{"order_id": o.ID, "bath_id": d.BathID, "department_id": "wrong"}
	s.call("POST", lookup, s.admin, "", query, 404, nil)
	query["order_id"] = o.Number
	s.call("POST", lookup, s.admin, "", query, 404, nil)
	query["department_id"] = d.ID
	verifyCounts := func(entered, inside, overdue, absent int) {
		t.Helper()
		var result map[string]any
		s.call("POST", lookup, s.admin, "", query, 200, &result)
		require.Len(t, result, 6)
		require.Equal(t, o.Number, result["order_number"])
		counts := result["attendance"].(map[string]any)
		for k, n := range map[string]int{"expected_guests": 3, "entered_guests": entered, "inside_guests": inside, "late_guests": entered, "overdue_guests": overdue, "no_show_guests": absent} {
			require.EqualValues(t, n, counts[k], k)
		}
	}
	verifyCounts(0, 0, 0, 0)
	ctx := context.Background()
	_, err = s.db.Exec(ctx, "UPDATE orders SET starts_at=now()-interval '10 minutes',ends_at=now()+interval '50 minutes' WHERE id=$1", o.ID)
	require.NoError(t, err)
	scan["action"] = "enter"
	s.call("POST", visit, s.admin, "", scan, 200, nil)
	verifyCounts(2, 2, 0, 0)
	scan["code"] = second.Seats[0].QR
	s.call("POST", visit, s.admin, "", scan, 409, nil)
	s.call("POST", reissue, c.Token, "", map[string]any{"version": o.Version}, 409, nil)
	// Move the synthetic entry to the previous local day, then record the exit through the real API.
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	today := time.Now().In(zone)
	midnight := time.Date(today.Year(), today.Month(), today.Day(), 0, 0, 0, 0, zone)
	start := midnight.Add(-time.Hour)
	_, err = s.db.Exec(ctx, "UPDATE orders SET starts_at=$2,ends_at=$3 WHERE id=$1", o.ID, start, midnight.Add(-time.Minute))
	require.NoError(t, err)
	_, err = s.db.Exec(ctx, "UPDATE ticket_visits SET entered_at=$2 WHERE order_id=$1", o.ID, start.Add(10*time.Minute))
	require.NoError(t, err)
	verifyCounts(2, 2, 2, 1)
	var page struct {
		Items []struct {
			ID string `json:"order_id"`
		}
	}
	list := fmt.Sprintf("/api/v1/admin/visits?status=overdue&bath_id=%d", d.BathID)
	s.call("GET", list, s.admin, "", nil, 200, &page)
	require.Len(t, page.Items, 1)
	require.Equal(t, o.ID, page.Items[0].ID)
	scan["action"] = "exit"
	s.call("POST", visit, s.admin, "", scan, 200, nil)
	verifyCounts(2, 0, 0, 1)
	s.call("GET", list, s.admin, "", nil, 200, &page)
	require.Empty(t, page.Items)
	day := start.Format(time.DateOnly)
	var report struct {
		Items []struct {
			Order      string         `json:"order_id"`
			Attendance map[string]int `json:"attendance"`
		}
	}
	s.call("GET", "/api/v1/admin/reports/orders?department_id="+d.ID+"&from="+day+"&to="+day, s.admin, "", nil, 200, &report)
	require.Len(t, report.Items, 1)
	require.Equal(t, o.ID, report.Items[0].Order)
	require.Equal(t, 2, report.Items[0].Attendance["late_guests"])
	require.Equal(t, 1, report.Items[0].Attendance["no_show_guests"])
	require.Zero(t, report.Items[0].Attendance["inside_guests"])
}
