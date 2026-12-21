package integration

import (
	"context"
	"fmt"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"net/url"
	"testing"
	"time"
)

const shifts = "/api/v1/admin/cashier/shifts"

type shiftView struct {
	Overnight    bool  `json:"open_since_previous_day"`
	CashSales    int64 `json:"cash_ticket_kopecks"`
	CardSales    int64 `json:"card_ticket_kopecks"`
	CardOvertime int64 `json:"card_overtime_kopecks"`
	Count        int64 `json:"count"`

	ID         string
	Version    int
	Expected   int64  `json:"expected_kopecks"`
	Card       int64  `json:"card_kopecks"`
	Difference *int64 `json:"difference_kopecks"`
}

func TestWalkinShift(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	var info managedDepartment
	s.call("POST", fmt.Sprintf("/api/v1/admin/baths/%d/departments", d.BathID), s.admin, "", map[string]any{"name": "Без мест", "mode": "info", "active": true}, 202, &info)
	s.waitDepartment(info.ID)
	path := "/api/v1/admin/walkins/" + info.ID
	s.call("GET", path, s.admin, "", nil, 200, nil)
	policy := map[string]any{"version": 0, "unit_kopecks": 10000, "duration_minutes": 60, "enabled": true, "capacity": 2}
	s.call("PUT", path, s.admin, "", policy, 200, nil)
	s.call("PUT", path, s.admin, "", policy, 409, nil)
	s.call("GET", "/api/v1/departments/"+info.ID+"/resources", "", "", nil, 404, nil)
	input := map[string]any{"bath_id": d.BathID, "opening_kopecks": 500}
	var shift shiftView
	key := uuid.NewString()
	s.call("POST", shifts, s.admin, key, input, 201, &shift)
	s.call("POST", shifts, s.admin, key, input, 201, nil)
	s.call("POST", shifts, s.admin, "", input, 409, nil)
	s.call("GET", shifts+"?status=open", s.admin, "", nil, 200, nil)
	sale := map[string]any{"shift_id": shift.ID, "version": 1, "test_tender": "card", "guests": []map[string]int{{"age": 30, "count": 2}}, "expected_amount_kopecks": 20000}
	var o, again staffOrderView
	k := uuid.NewString()
	type outcome struct {
		code int
		key  string
		err  error
	}
	start := make(chan struct{})
	done := make(chan outcome, 8)
	for range 8 {
		go func() {
			<-start
			attempt := uuid.NewString()
			code, _, err := s.raw("POST", path+"/sales", s.admin, attempt, sale)
			done <- outcome{code, attempt, err}
		}()
	}
	close(start)
	winners := 0
	for range 8 {
		result := <-done
		require.NoError(t, result.err)
		if result.code == 201 {
			winners++
			k = result.key
		} else {
			require.Equal(t, 409, result.code)
		}
	}
	require.Equal(t, 1, winners)
	s.call("POST", path+"/sales", s.admin, k, sale, 201, &o)
	s.call("POST", path+"/sales", s.admin, k, sale, 201, &again)
	require.Equal(t, o.ID, again.ID)
	require.Empty(t, o.Selection.ResourceIDs)
	s.call("POST", path+"/sales", s.admin, "", sale, 409, nil)
	s.call("GET", "/api/v1/admin/orders/"+o.ID, s.admin, "", nil, 200, nil)
	ticket, e := url.Parse(o.TicketURL)
	require.NoError(t, e)
	var pass struct {
		Code string `json:"verification_code"`
	}
	s.call("GET", ticket.Path, "", "", nil, 200, &pass)
	const visit = "/api/v1/admin/tickets/visit"
	scan := map[string]any{"code": pass.Code, "bath_id": 1, "action": "enter"}
	s.call("POST", visit, s.admin, "", scan, 404, nil)
	scan["bath_id"] = d.BathID
	key = uuid.NewString()
	s.call("POST", visit, s.admin, key, scan, 200, nil)
	s.call("POST", visit, s.admin, key, scan, 200, nil)
	s.call("POST", visit, s.admin, "", scan, 409, nil)
	s.call("GET", "/api/v1/admin/visits?status=inside", s.admin, "", nil, 200, nil)
	var summary struct{ Items []struct{ Inside int } }
	s.call("GET", fmt.Sprintf("/api/v1/admin/operations?bath_id=%d", d.BathID), s.admin, "", nil, 200, &summary)
	require.Len(t, summary.Items, 1)
	require.Equal(t, 1, summary.Items[0].Inside)
	scan["action"] = "exit"
	s.call("POST", visit, s.admin, "", scan, 200, nil)
	s.call("POST", visit, s.admin, "", scan, 409, nil)
	scan["action"] = "enter"
	s.call("POST", visit, s.admin, "", scan, 409, nil)
	closeBody := map[string]any{"version": shift.Version, "actual_kopecks": 400}
	end := shifts + "/" + shift.ID + "/close"
	s.call("POST", end, s.admin, "", closeBody, 409, nil)
	s.call("GET", shifts+"/"+shift.ID, s.admin, "", nil, 200, &shift)
	require.EqualValues(t, 500, shift.Expected)
	require.EqualValues(t, 20000, shift.Card)
	closeBody["version"] = shift.Version
	s.call("POST", end, s.admin, "", closeBody, 400, nil)
	closeBody["comment"] = "Пересчёт"
	key = uuid.NewString()
	s.call("POST", end, s.admin, key, closeBody, 200, &shift)
	require.NotNil(t, shift.Difference)
	require.EqualValues(t, -100, *shift.Difference)
	require.EqualValues(t, 20000, shift.CardSales)
	var discrepancies struct{ Items []shiftView }
	s.call("GET", fmt.Sprintf("%s?status=discrepancy&bath_id=%d", shifts, d.BathID), s.admin, "", nil, 200, &discrepancies)
	require.Len(t, discrepancies.Items, 1)
	require.Equal(t, shift.ID, discrepancies.Items[0].ID)
	var issues struct {
		Items []struct {
			Code  string
			Shift string `json:"shift_id"`
		}
	}
	s.call("GET", fmt.Sprintf("/api/v1/admin/operations/issues?scope=shifts&bath_id=%d", d.BathID), s.admin, "", nil, 200, &issues)
	require.Len(t, issues.Items, 1)
	require.Equal(t, "cash_discrepancy", issues.Items[0].Code)
	require.Equal(t, shift.ID, issues.Items[0].Shift)
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	now := time.Now().In(zone)
	var r struct {
		Performance struct {
			Turnover struct {
				Net     int64 `json:"shift_net_kopecks"`
				Invalid int   `json:"unmatched_count"`
			}
			Attendance struct {
				Entered int `json:"entered_guests"`
				Inside  int `json:"inside_guests"`
			}
			Closed []shiftView `json:"closed_shifts"`
		}
	}
	s.call("GET", fmt.Sprintf("/api/v1/admin/reports/period?from=%s&to=%s&bath_id=%d", now.AddDate(0, 0, -1).Format(time.DateOnly), now.Format(time.DateOnly), d.BathID), s.admin, "", nil, 200, &r)
	require.EqualValues(t, 20000, r.Performance.Turnover.Net)
	require.Zero(t, r.Performance.Turnover.Invalid)
	require.Equal(t, 2, r.Performance.Attendance.Entered)
	require.Zero(t, r.Performance.Attendance.Inside)
	require.Len(t, r.Performance.Closed, 1)
	require.Equal(t, shift.Difference, r.Performance.Closed[0].Difference)
	s.call("POST", end, s.admin, key, closeBody, 200, nil)
	s.call("POST", path+"/sales", s.admin, "", sale, 409, nil)
}
func TestHoldRecovery(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	c := s.create(s.find(d.ID, 1))
	s.hold(c)
	path := "/api/v1/admin/orders/" + c.Order.ID
	var o staffOrderView
	s.call("GET", path, s.admin, "", nil, 200, &o)
	b := map[string]any{"version": o.Version, "reason": "Проверка"}
	s.call("POST", path+"/recover", s.admin, "", b, 409, nil)
	_, err := s.db.Exec(context.Background(), "UPDATE orders SET held_at=now()-interval '3 minutes',expires_at=now()-interval '2 minutes' WHERE id=$1", o.ID)
	require.NoError(t, err)
	k := uuid.NewString()
	s.call("POST", path+"/recover", s.admin, k, b, 200, nil)
	s.call("POST", path+"/recover", s.admin, k, b, 200, nil)
	s.call("GET", path, s.admin, "", nil, 200, &o)
	require.Equal(t, "expired", o.Status)
}

func TestShiftCloseVersusSale(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	var info managedDepartment
	s.call("POST", fmt.Sprintf("/api/v1/admin/baths/%d/departments", d.BathID), s.admin, "", map[string]any{"name": "Закрытие кассы", "mode": "info", "active": true}, 202, &info)
	s.waitDepartment(info.ID)
	path := "/api/v1/admin/walkins/" + info.ID
	s.call("PUT", path, s.admin, "", map[string]any{"version": 0, "unit_kopecks": 10000, "duration_minutes": 60, "enabled": true, "capacity": 2}, 200, nil)
	var shift shiftView
	s.call("POST", shifts, s.admin, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 500}, 201, &shift)
	sale := map[string]any{"shift_id": shift.ID, "version": 1, "test_tender": "cash", "guests": []map[string]int{{"age": 30, "count": 1}}, "expected_amount_kopecks": 10000}
	end := shifts + "/" + shift.ID + "/close"
	type response struct {
		code int
		err  error
	}
	start := make(chan struct{})
	done := make(chan response, 2)
	submit := func(target string, body any) {
		<-start
		code, _, err := s.raw("POST", target, s.admin, uuid.NewString(), body)
		done <- response{code, err}
	}
	go submit(path+"/sales", sale)
	go submit(end, map[string]any{"version": shift.Version, "actual_kopecks": 500})
	close(start)
	a, b := <-done, <-done
	require.NoError(t, a.err)
	require.NoError(t, b.err)
	s.call("GET", shifts+"/"+shift.ID, s.admin, "", nil, 200, &shift)
	if shift.Difference == nil {
		require.ElementsMatch(t, []int{201, 409}, []int{a.code, b.code})
		require.EqualValues(t, 1, shift.Count)
		require.EqualValues(t, 10500, shift.Expected)
		s.call("POST", end, s.admin, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, &shift)
	} else {
		require.ElementsMatch(t, []int{200, 409}, []int{a.code, b.code})
		require.Zero(t, shift.Count)
		require.EqualValues(t, 500, shift.Expected)
	}
	require.NotNil(t, shift.Difference)
	require.Zero(t, *shift.Difference)
}

func TestRegisterNumber(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	a, b := s.loginAtBath(int(d.BathID), "cashier"), s.loginAtBath(int(d.BathID), "cashier")
	open := func(actor string, number, want int) shiftView {
		var result shiftView
		s.call("POST", shifts, actor, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0, "register_number": number}, want, &result)
		return result
	}
	closeShift := func(actor string, v shiftView) {
		s.call("POST", shifts+"/"+v.ID+"/close", actor, "", map[string]any{"version": v.Version, "actual_kopecks": 0}, 200, nil)
	}
	open(a, 0, 400)
	first := open(a, 1, 201)
	open(b, 1, 409)
	second := open(b, 2, 201)
	closeShift(a, first)
	closeShift(b, second)
	closeShift(b, open(b, 1, 201))
}
