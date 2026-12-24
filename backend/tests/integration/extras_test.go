package integration

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestExtraSales(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	cashier := s.loginAtBath(int(d.BathID), "cashier")
	manager := s.loginAtBath(int(d.BathID), "manager")
	path := "/api/v1/admin/departments/" + d.ID + "/extras"
	s.call("GET", "/api/v1/admin/departments/b1-male-general/extras", cashier, "", nil, 404, nil)
	s.call("PUT", path, cashier, "", map[string]any{}, 403, nil)
	var shift shiftView
	s.call("POST", shifts, cashier, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0}, 201, &shift)
	loc, _ := time.LoadLocation("Asia/Yekaterinburg")
	today := s.now.In(loc)
	first := today.AddDate(0, 0, 1)
	if first.AddDate(0, 0, 1).Month() != first.Month() {
		first = first.AddDate(0, 0, 1)
	}
	second := first.AddDate(0, 0, 1)
	var passOrder map[string]any
	for _, kind := range []string{"drink", "hygiene", "rental", "storage", "service", "pass"} {
		product := map[string]any{"name": "Тест " + kind, "kind": kind, "unit_kopecks": 10001, "version": 0, "active": true}
		if kind != "service" && kind != "pass" {
			product["stock"] = 2
		}
		var p struct {
			ID      string
			Version int
		}
		s.call("PUT", path, manager, "", product, 200, &p)
		in := map[string]any{"shift_id": shift.ID, "test_tender": "cash", "product_id": p.ID, "version": p.Version, "quantity": 2, "expected_amount_kopecks": 20002}
		if kind == "pass" {
			sel := s.find(d.ID, 1)
			sel.StartsAt = time.Date(second.Year(), second.Month(), second.Day(), 10, 0, 0, 0, loc)
			sel.EndsAt = sel.StartsAt.Add(time.Hour)
			dates := []string{first.Format(time.DateOnly), second.Format(time.DateOnly)}
			pass := map[string]any{"dates": dates, "start": "10:00", "end": "11:00", "resource_id": sel.ResourceIDs[0], "buyer": map[string]string{"name": "Покупатель", "phone": "+79000000043"}}
			in["quantity"], in["pass"], in["test_tender"], in["expected_amount_kopecks"] = 1, pass, "card", 10001
			pass["dates"] = []string{dates[0], second.AddDate(0, 1, 0).Format(time.DateOnly)}
			s.call("POST", path+"/sales", cashier, "", in, 400, nil)
			pass["dates"] = dates
			c := s.create(sel)
			s.hold(c)
			var conflict struct{ Error struct{ Message string } }
			s.call("POST", path+"/sales", cashier, "", in, 409, &conflict)
			require.Contains(t, conflict.Error.Message, second.Format("02.01.2006"))
			s.release(c)
			passOrder = in
		} else {
			in["expected_amount_kopecks"] = 1
			s.call("POST", path+"/sales", cashier, "", in, 409, nil)
			in["expected_amount_kopecks"] = 20002
		}
		key := uuid.NewString()
		var receipt struct {
			ID     string
			Visits []struct {
				Amount int64  `json:"amount_kopecks"`
				Ticket string `json:"ticket_token"`
			}
		}
		s.call("POST", path+"/sales", cashier, key, in, 201, &receipt)
		s.call("POST", path+"/sales", cashier, key, in, 201, nil)
		if kind == "pass" {
			require.Len(t, receipt.Visits, 2)
			require.EqualValues(t, 5001, receipt.Visits[0].Amount)
			require.EqualValues(t, 5000, receipt.Visits[1].Amount)
			for _, v := range receipt.Visits {
				s.call("GET", "/api/v1/tickets/"+v.Ticket, "", "", nil, 200, nil)
			}
			s.call("POST", path+"/sales", cashier, "", in, 409, nil)
		}
		if kind == "drink" || kind == "hygiene" {
			s.call("POST", path+"/sales", cashier, "", in, 409, nil)
		}
		if kind == "rental" || kind == "storage" {
			var issued struct{ Items []struct{ ID string } }
			s.call("GET", path+"/issued", cashier, "", nil, 200, &issued)
			require.Len(t, issued.Items, 1)
			require.Equal(t, receipt.ID, issued.Items[0].ID)
			back := map[string]string{"sale_id": receipt.ID}
			s.call("POST", path+"/return", cashier, "", back, 200, nil)
			s.call("POST", path+"/return", cashier, "", back, 409, nil)
		}
	}
	var list struct {
		Items []struct {
			Kind  string
			Stock *int
		}
	}
	s.call("GET", path, cashier, "", nil, 200, &list)
	require.Len(t, list.Items, 6)
	for _, p := range list.Items {
		switch p.Kind {
		case "drink", "hygiene":
			require.Zero(t, *p.Stock)
		case "rental", "storage":
			require.Equal(t, 2, *p.Stock)
		}
	}
	s.call("GET", shifts+"/"+shift.ID, cashier, "", nil, 200, &shift)
	require.EqualValues(t, 6, shift.Count)
	require.EqualValues(t, 100010, shift.Expected)
	require.EqualValues(t, 10001, shift.Card)
	require.Zero(t, shift.CardSales)
	s.call("GET", shifts+"/"+shift.ID+"/sales", cashier, "", nil, 200, nil)
	s.call("POST", shifts+"/"+shift.ID+"/close", cashier, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, nil)
	s.call("POST", path+"/sales", cashier, "", passOrder, 409, nil)
	date := today.Format(time.DateOnly)
	q := "?from=" + date + "&to=" + date + "&department_id=" + d.ID
	s.call("GET", "/api/v1/admin/reports/period"+q, s.admin, "", nil, 200, nil)
	csv := string(s.callBytes("GET", "/api/v1/admin/reports/accounting.csv"+q, s.admin, "", nil, 200))
	require.Equal(t, 7, strings.Count(csv, "\n"))
	for _, p := range list.Items {
		require.Contains(t, csv, "Тест "+p.Kind)
	}
}

func TestPassCabinet(t *testing.T) {
	s := visitorSuite(t)
	s.login()
	d := reviewDepartment(s.suite, "session")
	phone := testPhone()
	var shift shiftView
	s.call("POST", shifts, s.admin, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0}, 201, &shift)
	t.Cleanup(func() {
		s.call("GET", shifts+"/"+shift.ID, s.admin, "", nil, 200, &shift)
		s.call("POST", shifts+"/"+shift.ID+"/close", s.admin, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, nil)
	})
	path := "/api/v1/admin/departments/" + d.ID + "/extras"
	var p struct {
		ID      string
		Version int
	}
	s.call("PUT", path, s.admin, "", map[string]any{"name": "Месяц", "kind": "pass", "unit_kopecks": 10000, "version": 0, "active": true}, 200, &p)
	loc, _ := time.LoadLocation("Asia/Yekaterinburg")
	first := s.now.In(loc).AddDate(0, 0, 1)
	if first.AddDate(0, 0, 1).Month() != first.Month() {
		first = first.AddDate(0, 0, 1)
	}
	dates := []string{first.Format(time.DateOnly), first.AddDate(0, 0, 1).Format(time.DateOnly)}
	sel := s.find(d.ID, 2)
	var id, order, other, number, secondNumber string
	for _, seat := range sel.ResourceIDs {
		pass := map[string]any{"dates": dates, "start": "10:00", "end": "11:00", "resource_id": seat, "buyer": map[string]string{"name": "Посетитель", "phone": phone}}
		var receipt struct {
			ID     string
			Visits []struct {
				Order  string `json:"order_id"`
				Number string `json:"order_number"`
			}
		}
		s.call("POST", path+"/sales", s.admin, "", map[string]any{"shift_id": shift.ID, "test_tender": "card", "product_id": p.ID, "version": p.Version, "quantity": 1, "expected_amount_kopecks": 10000, "pass": pass}, 201, &receipt)
		if id == "" {
			id = receipt.ID
			require.Len(t, receipt.Visits, 2)
			number, secondNumber = receipt.Visits[0].Number, receipt.Visits[1].Number
			order = receipt.Visits[0].Order
			other = receipt.Visits[1].Order
		}
	}
	s.write("admin/orders/"+secondNumber+"/visitor-code", s.admin, "", map[string]bool{"purchase_verified": true}, 200)

	code := s.write("admin/orders/"+number+"/visitor-code", s.admin, "", map[string]bool{"purchase_verified": true}, 200)["claim_code"].(string)
	var n int
	require.NoError(t, s.db.QueryRow(t.Context(), "SELECT count(*) FROM visitor_claims c JOIN orders o ON o.id=c.order_id WHERE o.pass_id=$1", id).Scan(&n))
	require.Equal(t, 1, n)
	token := s.register(testPhone(), uuid.NewString())["token"].(string)
	target := "cabinet/orders/" + number + "/attach"
	claim := map[string]string{"claim_code": code}
	s.write(target, token, "", claim, 404)
	claim["proof"] = s.proof(phone, "claim", token, number)
	s.write(target, token, "", claim, 200)
	var list struct {
		Items []struct {
			Pass string `json:"pass_id"`
			URL  string `json:"ticket_url"`
		}
	}
	s.call("GET", "/api/v1/cabinet/tickets", token, "", nil, 200, &list)
	require.Len(t, list.Items, 2)
	for _, v := range list.Items {
		require.Equal(t, id, v.Pass)
		require.NotEmpty(t, v.URL)
	}

	var schedule struct {
		More  bool `json:"has_more"`
		Items []struct {
			ID      string `json:"order_id"`
			Seat    string `json:"pass_seat"`
			State   string `json:"pass_state"`
			Price   int    `json:"pass_price_kopecks"`
			Actions []string
		}
	}
	const route = "/api/v1/cabinet/orders?passes=true&limit=1"
	s.call("GET", route, token, "", nil, 200, &schedule)
	require.Len(t, schedule.Items, 2)
	require.False(t, schedule.More)
	require.Equal(t, order, schedule.Items[0].ID)
	require.Equal(t, other, schedule.Items[1].ID)
	for _, v := range schedule.Items {
		require.NotEmpty(t, v.Seat)
		require.Equal(t, 10000, v.Price)
		require.Equal(t, "upcoming", v.State)
		require.Equal(t, []string{"ticket"}, v.Actions)
	}
	s.call("GET", route+"&offset=1", token, "", nil, 200, &schedule)
	require.Empty(t, schedule.Items)
	s.call("GET", route+"&order_id="+order, token, "", nil, 400, nil)
}
