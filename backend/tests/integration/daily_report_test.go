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

type dailyTotals struct {
	ConfirmedWeb       int64 `json:"confirmed_web"`
	ConfirmedPhone     int64 `json:"confirmed_phone"`
	ConfirmedFrontDesk int64 `json:"confirmed_front_desk"`
	ActiveHolds        int64 `json:"active_holds"`
	CancelledStaff     int64 `json:"cancelled_staff"`
	TestPaid           int64 `json:"test_paid_kopecks"`
	ConfirmedSeconds   int64 `json:"confirmed_resource_seconds"`
	HeldSeconds        int64 `json:"held_resource_seconds"`
	BlockedSeconds     int64 `json:"blocked_resource_seconds"`
}

type departmentTotals struct {
	BathID       int    `json:"bath_id"`
	DepartmentID string `json:"department_id"`
	dailyTotals
}

func TestDailyOperationalReport(t *testing.T) {
	s := newSuite(t)
	s.login()
	const path = "/api/v1/admin/reports/daily"
	const periodPath = "/api/v1/admin/reports/period"
	const ordersPath = "/api/v1/admin/reports/orders"
	s.call("GET", path+"?date=2026-02-29", s.admin, "", nil, 400, nil)
	s.call("GET", path+"?date=9999-12-31", s.admin, "", nil, 400, nil)
	s.call("GET", path+"?date=2026-02-28&bath_id=0", s.admin, "", nil, 400, nil)
	s.call("GET", path+"?date=2026-02-28", "", "", nil, 401, nil)
	s.call("GET", periodPath+"?from=2026-11-25&to=2026-12-01", "", "", nil, 401, nil)
	s.call("GET", ordersPath+"?from=2026-11-25&to=2026-12-01", "", "", nil, 401, nil)
	s.call("GET", ordersPath+"?from=2026-11-25&to=2026-12-01&status=expired", s.admin, "", nil, 400, nil)
	s.call("GET", ordersPath+"?from=2026-11-25&to=2026-12-01&after_start=2026-11-28T15:00:00Z", s.admin, "", nil, 400, nil)
	for _, query := range []string{
		"from=2026-11-25",
		"from=2026-11-25&to=2026-11-24",
		"from=2026-11-25&to=2026-12-09",
		"from=2026-11-25&to=2026-11-25&bath_id=0",
	} {
		s.call("GET", periodPath+"?"+query, s.admin, "", nil, 400, nil)
	}

	department := reviewDepartment(s, "session")
	first := s.find(department.ID, 2)
	second := first
	first.ResourceIDs, second.ResourceIDs = first.ResourceIDs[:1], second.ResourceIDs[1:]
	first.Guests = []map[string]any{{"age": 31, "count": 1}}
	second.Guests = first.Guests
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	date, err := time.ParseInLocation(time.DateOnly, first.StartsAt.In(zone).Format(time.DateOnly), zone)
	require.NoError(t, err)
	until := date.AddDate(0, 0, 1)
	visitSeconds := int64(first.EndsAt.Sub(first.StartsAt).Seconds())

	var report struct {
		Date        string             `json:"date"`
		From        time.Time          `json:"from"`
		Until       time.Time          `json:"until"`
		TimeZone    string             `json:"time_zone"`
		Currency    string             `json:"currency"`
		TestMode    bool               `json:"test_mode"`
		Totals      dailyTotals        `json:"totals"`
		Departments []departmentTotals `json:"departments"`
	}
	read := func(caller, day string) {
		t.Helper()
		query := url.Values{"date": {day}, "bath_id": {fmt.Sprint(department.BathID)}, "department_id": {department.ID}}
		s.call("GET", path+"?"+query.Encode(), caller, "", nil, 200, &report)
	}
	read(s.admin, date.Format(time.DateOnly))
	require.Equal(t, date.Format(time.DateOnly), report.Date)
	require.Equal(t, "Asia/Yekaterinburg", report.TimeZone)
	require.True(t, report.From.Equal(date))
	require.True(t, report.Until.Equal(until))
	require.True(t, report.TestMode)
	require.Equal(t, "RUB", report.Currency)
	require.Equal(t, dailyTotals{}, report.Totals)

	web := s.create(first)
	webHold := s.hold(web)
	var accepted attempt
	s.call("POST", "/api/v1/orders/"+web.Order.ID+"/payments", web.Token, "", paymentBody(webHold, "success"), 202, &accepted)
	s.waitAttempt(web, accepted, "accepted")
	expiring := s.create(second)
	s.hold(expiring)
	read(s.admin, date.Format(time.DateOnly))
	require.Equal(t, dailyTotals{ConfirmedWeb: 1, ActiveHolds: 1, TestPaid: webHold.Order.Amount, ConfirmedSeconds: visitSeconds, HeldSeconds: visitSeconds}, report.Totals)
	const archive = "/api/v1/admin/reports/snapshots"
	body := map[string]any{"from": report.Date, "to": report.Date, "department_id": department.ID}
	key := uuid.NewString()
	type metadata struct {
		ID string `json:"id"`
	}
	var saved, replay metadata
	s.call("POST", archive, s.admin, key, body, 201, &saved)
	require.NotEmpty(t, saved.ID)
	original := report.Totals
	_, err = s.db.Exec(context.Background(), `UPDATE orders SET held_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`, expiring.Order.ID)
	require.NoError(t, err)
	read(s.admin, date.Format(time.DateOnly))
	require.Zero(t, report.Totals.ActiveHolds)
	require.Zero(t, report.Totals.HeldSeconds)
	s.call("POST", archive, s.admin, key, body, 201, &replay)
	require.Equal(t, saved, replay)
	var frozen struct {
		Report struct {
			Totals dailyTotals `json:"totals"`
		} `json:"report"`
	}
	s.call("GET", archive+"/"+saved.ID, s.admin, "", nil, 200, &frozen)
	require.Equal(t, original, frozen.Report.Totals)
	var history struct {
		Items    []metadata `json:"items"`
		Before   string     `json:"next_before"`
		BeforeID string     `json:"next_before_id"`
	}
	lookup := archive + "?department_id=" + department.ID
	s.call("GET", lookup, s.admin, "", nil, 200, &history)
	require.Equal(t, []metadata{saved}, history.Items)
	var latest metadata
	s.call("POST", archive, s.admin, "", body, 201, &latest)
	s.call("GET", lookup+"&limit=1", s.admin, "", nil, 200, &history)
	require.Equal(t, []metadata{latest}, history.Items)
	cursor := url.Values{"before": {history.Before}, "before_id": {history.BeforeID}}
	s.call("GET", lookup+"&limit=1&"+cursor.Encode(), s.admin, "", nil, 200, &history)
	require.Equal(t, []metadata{saved}, history.Items)

	var price quote
	s.call("POST", "/api/v1/quotes", "", "", second, 200, &price)
	staffBody := map[string]any{"selection": second, "buyer": map[string]string{"name": "Тест сводки", "phone": "+79000000000"}, "channel": "phone", "expected_amount_kopecks": price.Amount}
	const staffPath = "/api/v1/admin/orders/staff-bookings"
	var phone staffOrderView
	s.call("POST", staffPath, s.admin, "", staffBody, 201, &phone)
	read(s.admin, date.Format(time.DateOnly))
	require.Equal(t, int64(1), report.Totals.ConfirmedPhone)
	s.call("POST", "/api/v1/admin/orders/"+phone.ID+"/cancel", s.admin, "", map[string]any{"version": phone.Version, "reason": "Тест сводки"}, 200, nil)
	staffBody["channel"] = "front_desk"
	s.call("POST", staffPath, s.admin, "", staffBody, 201, nil)

	s.call("POST", "/api/v1/admin/resource-blocks", s.admin, "", map[string]any{
		"department_id": department.ID, "resource_ids": append(append([]string{}, first.ResourceIDs...), second.ResourceIDs...),
		"starts_at": until.Add(-30 * time.Minute), "ends_at": until.Add(30 * time.Minute), "reason": "Тест полуночи",
	}, 201, nil)
	read(s.admin, date.Format(time.DateOnly))
	require.Len(t, report.Departments, 1)
	require.Equal(t, department.ID, report.Departments[0].DepartmentID)
	require.Equal(t, department.BathID, report.Departments[0].BathID)
	firstDay := dailyTotals{ConfirmedWeb: 1, ConfirmedFrontDesk: 1, CancelledStaff: 1, TestPaid: webHold.Order.Amount, ConfirmedSeconds: 2 * visitSeconds, BlockedSeconds: 3600}
	require.Equal(t, firstDay, report.Totals)
	require.Equal(t, report.Totals, report.Departments[0].dailyTotals)
	read(s.admin, until.Format(time.DateOnly))
	secondDay := dailyTotals{BlockedSeconds: 3600}
	require.Equal(t, secondDay, report.Totals)

	var period struct {
		From        string             `json:"from"`
		To          string             `json:"to"`
		TimeZone    string             `json:"time_zone"`
		TestMode    bool               `json:"test_mode"`
		Totals      dailyTotals        `json:"totals"`
		Departments []departmentTotals `json:"departments"`
		Days        []struct {
			Date   string      `json:"date"`
			Totals dailyTotals `json:"totals"`
		} `json:"days"`
	}
	readPeriod := func(caller string, from, to time.Time) {
		t.Helper()
		query := url.Values{"from": {from.Format(time.DateOnly)}, "to": {to.Format(time.DateOnly)}, "bath_id": {fmt.Sprint(department.BathID)}, "department_id": {department.ID}}
		s.call("GET", periodPath+"?"+query.Encode(), caller, "", nil, 200, &period)
	}
	readPeriod(s.admin, date, date)
	require.Len(t, period.Days, 1)
	require.Equal(t, firstDay, period.Totals)
	readPeriod(s.admin, date, until)
	require.True(t, period.TestMode)
	require.Equal(t, "Asia/Yekaterinburg", period.TimeZone)
	require.Equal(t, date.Format(time.DateOnly), period.From)
	require.Equal(t, until.Format(time.DateOnly), period.To)
	require.Len(t, period.Days, 2)
	require.Equal(t, period.From, period.Days[0].Date)
	require.Equal(t, firstDay, period.Days[0].Totals)
	require.Equal(t, period.To, period.Days[1].Date)
	require.Equal(t, secondDay, period.Days[1].Totals)
	wantPeriod := firstDay
	wantPeriod.BlockedSeconds += secondDay.BlockedSeconds
	require.Equal(t, wantPeriod, period.Totals)
	type orderLine struct {
		ID     string `json:"order_id"`
		BathID int    `json:"bath_id"`
		Source string `json:"booking_source"`
		Status string `json:"status"`
		Quoted int64  `json:"quoted_kopecks"`
		Paid   int64  `json:"test_paid_kopecks"`
	}
	var details struct {
		Items []orderLine `json:"items"`
		Next  *struct {
			AfterStart   string `json:"after_start"`
			AfterOrderID string `json:"after_order_id"`
		} `json:"next"`
	}
	ordersURL := func(extra url.Values) string {
		t.Helper()
		query := url.Values{"from": {date.Format(time.DateOnly)}, "to": {until.Format(time.DateOnly)}, "department_id": {department.ID}}
		for key, value := range extra {
			query[key] = value
		}
		return ordersPath + "?" + query.Encode()
	}
	s.call("GET", ordersURL(url.Values{"limit": {"2"}}), s.admin, "", nil, 200, &details)
	require.NotNil(t, details.Next)
	require.Len(t, details.Items, 2)
	lines := append([]orderLine{}, details.Items...)
	s.call("GET", ordersURL(url.Values{"limit": {"2"}, "after_start": {details.Next.AfterStart}, "after_order_id": {details.Next.AfterOrderID}}), s.admin, "", nil, 200, &details)
	require.Nil(t, details.Next)
	require.Len(t, details.Items, 1)
	lines = append(lines, details.Items...)
	var paid int64
	var sources []string
	for _, line := range lines {
		sources = append(sources, line.Source)
		paid += line.Paid
		require.Equal(t, department.BathID, line.BathID)
	}
	require.ElementsMatch(t, []string{"web", "phone", "front_desk"}, sources)
	require.Equal(t, wantPeriod.TestPaid, paid)
	s.call("GET", ordersURL(url.Values{"status": {"cancelled"}, "booking_source": {"phone"}}), s.admin, "", nil, 200, &details)
	require.Equal(t, []orderLine{{ID: phone.ID, BathID: department.BathID, Source: "phone", Status: "cancelled", Quoted: price.Amount}}, details.Items)
	require.Len(t, period.Departments, 1)
	require.Equal(t, wantPeriod, period.Departments[0].dailyTotals)
	last := date.AddDate(0, 0, 13)
	readPeriod(s.admin, date, last)
	require.Len(t, period.Days, 14)
	require.Equal(t, last.Format(time.DateOnly), period.Days[13].Date)
	require.Equal(t, dailyTotals{}, period.Days[13].Totals)
	require.Equal(t, wantPeriod, period.Totals)

	username, password := "report-"+uuid.NewString(), uuid.NewString()
	s.call("POST", "/api/v1/admin/employees", s.admin, "", map[string]any{
		"username": username, "display_name": "Тест прав сводки", "password": password, "role": "admin", "bath_ids": []int{1},
	}, 201, nil)
	var session struct {
		Token string `json:"access_token"`
	}
	s.call("POST", "/api/v1/admin/sessions", "", "", map[string]string{"username": username, "password": password}, 201, &session)
	s.call("GET", lookup, session.Token, "", nil, 200, &history)
	require.Empty(t, history.Items)
	s.call("GET", archive+"/"+saved.ID, session.Token, "", nil, 404, nil)
	s.call("POST", archive, session.Token, "", body, 404, nil)
	s.call("GET", "/api/v1/admin/departments/"+department.ID+"/layout", session.Token, "", nil, 404, nil)
	read(session.Token, date.Format(time.DateOnly))
	require.NotNil(t, report.Departments)
	require.Empty(t, report.Departments)
	require.Equal(t, dailyTotals{}, report.Totals)
	readPeriod(session.Token, date, until)
	require.Empty(t, period.Departments)
	require.Equal(t, dailyTotals{}, period.Totals)
	require.Len(t, period.Days, 2)
	for _, day := range period.Days {
		require.Equal(t, dailyTotals{}, day.Totals)
	}
	s.call("GET", ordersURL(nil), session.Token, "", nil, 200, &details)
	require.Empty(t, details.Items)
	require.Nil(t, details.Next)
	s.call("GET", path+"?date="+date.Format(time.DateOnly), session.Token, "", nil, 200, &report)
	require.NotEmpty(t, report.Departments)
	for _, d := range report.Departments {
		require.Equal(t, 1, d.BathID)
	}
}
