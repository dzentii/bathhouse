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

func TestCashierRolesAndSale(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	cashier, manager, accountant := s.loginAtBath(int(d.BathID), "cashier"), s.loginAtBath(int(d.BathID), "manager"), s.loginAtBath(int(d.BathID), "accountant")
	const base = "/api/v1/admin/cashier/holds"
	dep := "/api/v1/admin/departments/" + d.ID
	for _, token := range []string{cashier, manager, accountant} {
		s.call("POST", "/api/v1/admin/orders/payment-links", token, "", map[string]any{}, 403, nil)
		s.call("GET", "/api/v1/admin/employees", token, "", nil, 403, nil)
		s.call("GET", "/api/v1/admin/orders", token, "", nil, 403, nil)
		s.call("GET", "/api/v1/admin/baths/1", token, "", nil, 404, nil)
		s.call("GET", fmt.Sprintf("/api/v1/admin/baths/%d", d.BathID), token, "", nil, 200, nil)
	}
	s.call("GET", dep+"/layout", cashier, "", nil, 403, nil)
	s.call("GET", dep+"/layout", manager, "", nil, 200, nil)
	s.call("GET", dep+"/layout", accountant, "", nil, 403, nil)
	s.call("GET", base, accountant, "", nil, 403, nil)
	s.call("GET", base, manager, "", nil, 403, nil)
	s.call("GET", "/api/v1/admin/schedules/"+d.ID, cashier, "", nil, 200, nil)
	sel := s.find(d.ID, 1)
	const sales = "/api/v1/admin/reports/sales?from=2026-01-01T10:00:00Z&until=2026-01-01T20:00:00Z"
	s.call("GET", sales, accountant, "", nil, 200, nil)
	s.call("GET", sales, cashier, "", nil, 403, nil)
	preview := map[string]any{"department_id": d.ID, "starts_at": sel.StartsAt, "ends_at": sel.EndsAt, "resource_ids": sel.ResourceIDs}
	s.call("POST", "/api/v1/admin/resource-blocks/preview", manager, "", preview, 200, nil)
	s.call("POST", "/api/v1/admin/resource-blocks/preview", accountant, "", preview, 403, nil)
	var price quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
	body := map[string]any{"selection": sel, "buyer": map[string]string{"name": "Test", "phone": "+79000000043"}, "expected_amount_kopecks": price.Amount, "hold_minutes": 31}
	s.call("POST", base, cashier, "", body, 400, nil)
	body["hold_minutes"] = 3
	body["buyer"].(map[string]string)["email"] = "invalid"
	s.call("POST", base, cashier, "", body, 400, nil)
	body["buyer"].(map[string]string)["email"] = "cashier@example.test"
	web := s.create(sel)
	type view struct {
		staffOrderView
		Tender string    `json:"test_tender"`
		HeldAt time.Time `json:"held_at"`
	}
	var first, again view
	key := uuid.NewString()
	s.call("POST", base, cashier, key, body, 201, &first)
	require.Equal(t, "held", first.Status)
	require.Equal(t, "cashier", first.BookingSource)
	require.Equal(t, 3*time.Minute, first.ExpiresAt.Sub(first.HeldAt))
	s.call("POST", base, cashier, key, body, 201, &again)
	require.Equal(t, first.ID, again.ID)
	var list struct{ Items []view }
	s.call("GET", base, cashier, "", nil, 200, &list)
	require.Len(t, list.Items, 1)
	s.call("GET", base+"/"+first.ID, s.admin, "", nil, 404, nil)
	s.call("POST", "/api/v1/orders/"+web.Order.ID+"/hold", web.Token, "", map[string]any{}, 409, nil)
	s.call("POST", base+"/"+first.ID+"/release", cashier, "", map[string]any{"version": first.Version}, 200, nil)
	s.hold(web)
	s.call("POST", base, cashier, "", body, 409, nil)
	s.release(web)
	s.call("POST", base, cashier, "", body, 201, &first)
	_, err := s.db.Exec(context.Background(), "UPDATE orders SET held_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", first.ID)
	require.NoError(t, err)
	confirm := map[string]any{"version": first.Version, "test_tender": "cash", "expected_amount_kopecks": price.Amount}
	s.call("POST", base+"/"+first.ID+"/confirm", cashier, "", confirm, 409, nil)
	s.call("POST", base, cashier, "", body, 201, &first)
	path := base + "/" + first.ID
	confirm["expected_amount_kopecks"] = price.Amount + 1
	s.call("POST", path+"/confirm", cashier, "", confirm, 409, nil)
	confirm["expected_amount_kopecks"] = price.Amount
	s.call("POST", path+"/confirm", cashier, "", confirm, 409, nil)
	var shift shiftView
	s.call("POST", shifts, cashier, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 500}, 201, &shift)
	s.call("GET", shifts+"/"+shift.ID, accountant, "", nil, 200, nil)
	s.call("POST", shifts+"/"+shift.ID+"/close", accountant, "", map[string]any{}, 403, nil)
	confirm["shift_id"] = shift.ID
	key = uuid.NewString()
	s.call("POST", path+"/confirm", cashier, key, confirm, 200, &again)
	require.Equal(t, "confirmed", again.Status)
	require.Equal(t, "cash", again.Tender)
	s.call("GET", shifts+"/"+shift.ID, cashier, "", nil, 200, &shift)
	require.Equal(t, price.Amount+500, shift.Expected)
	closeShift := map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}
	s.call("POST", shifts+"/"+shift.ID+"/close", s.admin, "", closeShift, 400, nil)
	closeShift["comment"] = "Проверка закрытия владельцем"
	s.call("POST", shifts+"/"+shift.ID+"/close", s.admin, "", closeShift, 200, nil)

	require.NotEmpty(t, again.TicketURL)
	mailPath := "/api/v1/admin/orders/" + again.ID + "/mail"
	s.call("GET", mailPath, accountant, "", nil, 403, nil)
	s.call("POST", mailPath, manager, "", map[string]any{}, 403, nil)
	watchMail(t, s, again.ID, "", cashier)("ticket")
	ticket, err := url.Parse(again.TicketURL)
	require.NoError(t, err)
	var pass struct {
		Code string `json:"verification_code"`
	}
	s.call("GET", ticket.Path, "", "", nil, 200, &pass)
	require.NotEmpty(t, pass.Code)
	require.NotContains(t, ticket.Path, pass.Code)
	const verify = "/api/v1/admin/tickets/verify"
	for range 2 {
		s.call("POST", verify, cashier, "", map[string]string{"code": pass.Code}, 200, nil)
	}
	s.call("POST", verify, accountant, "", map[string]string{"code": pass.Code}, 403, nil)
	s.call("POST", verify, cashier, "", map[string]string{"code": pass.Code + "0"}, 404, nil)
	s.call("POST", path+"/confirm", cashier, key, confirm, 200, nil)
	s.call("POST", path+"/confirm", cashier, "", confirm, 409, nil)
	s.call("POST", path+"/release", cashier, "", map[string]any{"version": again.Version}, 409, nil)
	s.call("POST", "/api/v1/admin/orders/"+first.ID+"/cancel", s.admin, "", map[string]any{"version": again.Version, "reason": "test"}, 409, nil)
	s.call("GET", path, cashier, "", nil, 200, nil)
	var audit struct {
		Items []struct {
			Name string `json:"actor_name"`
		}
	}
	s.call("GET", fmt.Sprintf("/api/v1/admin/audit?action=order.cashier_confirmed&bath_id=%d&admin_id=%s", d.BathID, first.StaffActorID), s.admin, "", nil, 200, &audit)
	require.Len(t, audit.Items, 1)
	require.Equal(t, "QA cashier", audit.Items[0].Name)
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	day := sel.StartsAt.In(zone).Format(time.DateOnly)
	daily := "/api/v1/admin/reports/daily?date=" + day + "&department_id=" + d.ID
	var report struct{ Totals dailyTotals }
	s.call("GET", daily, cashier, "", nil, 403, nil)
	s.call("GET", daily, accountant, "", nil, 200, &report)
	require.Equal(t, price.Amount, report.Totals.TestPaid)
	require.Equal(t, int64(1), report.Totals.ConfirmedFrontDesk)
	var contacts struct {
		Version  int
		Contacts []struct{ Phone string }
	}
	bath := fmt.Sprintf("/api/v1/admin/baths/%d", d.BathID)
	s.call("GET", bath, manager, "", nil, 200, &contacts)
	s.call("PATCH", bath, manager, "", map[string]any{"version": contacts.Version, "contacts": []any{map[string]string{"label": "Касса", "phone": "+7 900 000 00 01"}}}, 200, nil)
	s.call("GET", fmt.Sprintf("/api/v1/baths/%d", d.BathID), "", "", nil, 200, &contacts)
	require.Len(t, contacts.Contacts, 1)
}

func TestSimultaneousCashAndWeb(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	sel := s.find(d.ID, 1)
	var price quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
	web := s.create(sel)
	body := map[string]any{"selection": sel, "buyer": map[string]string{"name": "QA", "phone": "+79000000011"}, "expected_amount_kopecks": price.Amount}
	const path = "/api/v1/admin/cashier/holds"
	type result struct {
		status int
		err    error
	}
	start := make(chan struct{})
	done := make(chan result, 17)
	for i := 0; i < 17; i++ {
		go func() {
			<-start
			if i == 0 {
				code, _, err := s.raw("POST", "/api/v1/orders/"+web.Order.ID+"/hold", web.Token, uuid.NewString(), map[string]any{})
				done <- result{code, err}
			} else {
				code, _, err := s.raw("POST", path, s.admin, uuid.NewString(), body)
				done <- result{code, err}
			}
		}()
	}
	close(start)
	winners, conflicts := 0, 0
	for range 17 {
		r := <-done
		require.NoError(t, r.err)
		switch r.status {
		case 200, 201:
			winners++
		case 409:
			conflicts++
		default:
			t.Errorf("HTTP %d", r.status)
		}
	}
	require.Equal(t, 1, winners)
	require.Equal(t, 16, conflicts)
	var count int
	require.NoError(t, s.db.QueryRow(context.Background(), "SELECT count(*) FROM allocations WHERE resource_id=$1 AND active", sel.ResourceIDs[0]).Scan(&count))
	require.Equal(t, 1, count)
	if s.read(web).Status == "held" {
		s.release(web)
	} else {
		var held staffOrderView
		require.NoError(t, s.db.QueryRow(context.Background(), "SELECT id::text,version FROM orders WHERE department_id=$1 AND booking_source='cashier' AND status='held'", d.ID).Scan(&held.ID, &held.Version))
		s.call("POST", path+"/"+held.ID+"/release", s.admin, "", map[string]any{"version": held.Version}, 200, nil)
	}
}

func (s *suite) loginAtBath(bathID int, role string) string {
	user, password := "qa-"+uuid.NewString(), uuid.NewString()
	var e employeeView
	s.call("POST", "/api/v1/admin/employees", s.admin, "", map[string]any{"username": user, "display_name": "QA " + role, "role": role, "password": password, "bath_ids": []int{bathID}}, 201, &e)
	s.t.Cleanup(func() {
		s.call("PATCH", "/api/v1/admin/employees/"+e.ID, s.admin, "", map[string]any{"version": e.Version, "active": false}, 200, nil)
	})
	var session struct {
		Token string `json:"access_token"`
	}
	s.call("POST", "/api/v1/admin/sessions", "", "", map[string]string{"username": user, "password": password}, 201, &session)
	return session.Token
}
func TestTwoCashiers(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	a, b := s.loginAtBath(int(d.BathID), "cashier"), s.loginAtBath(int(d.BathID), "cashier")
	sel := s.find(d.ID, 1)
	var price quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
	body := map[string]any{"selection": sel, "buyer": map[string]string{"name": "Тест", "phone": "+79000000011"}, "expected_amount_kopecks": price.Amount}
	const path = "/api/v1/admin/cashier/holds"
	var held staffOrderView
	s.call("POST", path, a, "", body, 201, &held)
	occupancy := "/api/v1/admin/departments/" + d.ID + "/occupancy?from=" + url.QueryEscape(sel.StartsAt.Format(time.RFC3339)) + "&until=" + url.QueryEscape(sel.EndsAt.Format(time.RFC3339))
	check := func(expected int) {
		for _, token := range []string{a, b} {
			var page struct {
				Items []struct {
					Resource string `json:"resource_id"`
					State    string
				}
			}
			s.call("GET", occupancy, token, "", nil, 200, &page)
			require.Len(t, page.Items, expected)
			if expected > 0 {
				require.Equal(t, "held", page.Items[0].State)
				require.Equal(t, sel.ResourceIDs[0], page.Items[0].Resource)
			}
		}
	}
	check(1)
	s.call("POST", path, b, "", body, 409, nil)
	s.call("POST", path+"/"+held.ID+"/release", a, "", map[string]any{"version": held.Version}, 200, nil)
	check(0)
	s.call("POST", path, b, "", body, 201, &held)
	check(1)
	s.call("POST", path+"/"+held.ID+"/release", b, "", map[string]any{"version": held.Version}, 200, nil)
}
