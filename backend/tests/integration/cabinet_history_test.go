package integration

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestCabinetHistoryPages(t *testing.T) {
	s := visitorSuite(t)
	s.login()
	d := reviewDepartment(s.suite, "session")
	phone := testPhone()
	token := s.register(phone, uuid.NewString())["token"].(string)
	const orders = "/api/v1/cabinet/orders"
	input := map[string]any{"selection": s.find(d.ID, 1), "buyer": map[string]string{"name": "История покупок", "phone": phone}}
	ids := map[string]bool{}
	for range 26 {
		var c created
		s.call("POST", orders, token, "", input, 201, &c)
		require.NotEmpty(t, c.Order.ID)
		ids[c.Order.ID] = true
		c.Token = token
		s.release(c)
	}
	for _, offset := range []int{0, 25} {
		var page struct {
			Items []struct {
				ID string `json:"order_id"`
			}
			More bool `json:"has_more"`
		}
		path := fmt.Sprintf("%s?department_id=%s&status=released&limit=25&offset=%d", orders, d.ID, offset)
		s.call("GET", path, token, "", nil, 200, &page)
		require.Equal(t, offset == 0, page.More)
		require.Len(t, page.Items, min(25, 26-offset))
		for _, row := range page.Items {
			require.True(t, ids[row.ID], "missing or duplicate order")
			delete(ids, row.ID)
		}
	}
	require.Empty(t, ids)
}

func TestPartialRefundTurnover(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	sel := s.find(d.ID, 2)
	c := s.create(sel)
	h := s.hold(c)
	require.EqualValues(t, 200000, h.Order.Amount)
	var a attempt
	s.call("POST", "/api/v1/orders/"+c.Order.ID+"/payments", c.Token, "", paymentBody(h, "success"), 202, &a)
	s.waitAttempt(c, a, "accepted")
	var o struct {
		ID      string
		Version int
	}
	s.call("GET", "/api/v1/admin/orders/"+c.Order.ID, s.admin, "", nil, 200, &o)
	base := "/api/v1/admin/orders/" + o.ID + "/refund"
	in := map[string]any{"version": o.Version, "seat_indices": []int{1}, "expected_amount_kopecks": 100000}
	s.call("POST", base, s.admin, "", in, 200, nil)
	s.call("POST", base, s.admin, "", in, 409, nil)
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	q := fmt.Sprintf("?from=%s&to=%s&department_id=%s", s.now.In(zone).AddDate(0, 0, -1).Format(time.DateOnly), sel.StartsAt.In(zone).Format(time.DateOnly), d.ID)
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
	s.call("GET", "/api/v1/admin/reports/period"+q, s.admin, "", nil, 200, &r)
	require.EqualValues(t, 200000, r.Performance.Turnover.Gross)
	require.EqualValues(t, 100000, r.Performance.Turnover.Net)
	require.EqualValues(t, 100000, r.Performance.Turnover.Web)
	require.Equal(t, 1, r.Performance.Attendance.Expected)
}

// A phone confirmation belongs to one visitor and one order. Even a fresh
// confirmation for a second profile must not move an already attached order.
func TestGuestOrderCannotMoveBetweenProfiles(t *testing.T) {
	s := visitorSuite(t)
	s.login()
	d := reviewDepartment(s.suite, "session")
	phone := testPhone()
	first := s.register(testPhone(), uuid.NewString())["token"].(string)
	second := s.register(testPhone(), uuid.NewString())["token"].(string)
	var guest created
	input := map[string]any{"selection": s.find(d.ID, 1), "buyer": map[string]string{"name": "Посетитель", "phone": phone}}
	s.call("POST", "/api/v1/orders", "", "", input, 201, &guest)
	id := guest.Order.ID
	claim := func(token string, want int) {
		proof := s.proof(phone, "claim", token, guest.Order.Number)
		s.write("cabinet/orders/"+guest.Order.Number+"/attach", token, "", map[string]string{"proof": proof, "order_token": guest.Token}, want)
	}
	claim(first, 200)
	s.age(phone)
	claim(second, 404)
	for _, tab := range []string{"orders", "tickets", "payments", "visits", "refunds"} {
		var page struct {
			Items []struct {
				ID string `json:"order_id"`
			}
		}
		s.call("GET", "/api/v1/cabinet/"+tab+"?order_id="+id, second, "", nil, 200, &page)
		require.Empty(t, page.Items)
	}
	s.call("GET", "/api/v1/orders/"+id, first, "", nil, 200, nil)
	s.call("GET", "/api/v1/orders/"+id, second, "", nil, 404, nil)
	s.release(guest)
}

func TestCabinetSaunaBalance(t *testing.T) {
	s := visitorSuite(t)
	s.login()
	d := reviewDepartment(s.suite, "sauna")
	setDeposit(s.suite, d.ID, 50)
	phone := testPhone()
	token := s.register(phone, uuid.NewString())["token"].(string)
	const orders = "/api/v1/cabinet/orders"
	var c created
	s.call("POST", orders, token, "", map[string]any{"selection": s.find(d.ID, 1), "buyer": map[string]string{"name": "Посетитель", "phone": phone}}, 201, &c)
	c.Token = token
	h := s.hold(c)
	dep := h.Order.Quote.Deposit
	due := h.Order.Amount - dep
	require.Equal(t, (h.Order.Amount+1)/2, dep)
	for _, part := range []string{"deposit", "balance"} {
		body := paymentBody(h, "success")
		body["part"] = part
		body["amount_kopecks"] = map[string]int64{"deposit": dep, "balance": due}[part]
		var pay attempt
		s.call("POST", "/api/v1/orders/"+c.Order.ID+"/payments", token, "", body, 202, &pay)
		s.waitAttempt(c, pay, "accepted")
		var list struct {
			Items []struct {
				Amount  int64 `json:"amount_kopecks"`
				Deposit int64 `json:"deposit_paid_kopecks"`
				Due     int64 `json:"balance_due_kopecks"`
				Actions []string
			}
		}
		s.call("GET", orders+"?order_id="+c.Order.ID, token, "", nil, 200, &list)
		require.Len(t, list.Items, 1)
		row := list.Items[0]
		require.Equal(t, h.Order.Amount, row.Amount)
		if part == "deposit" {
			require.Equal(t, dep, row.Deposit)
			require.Equal(t, due, row.Due)
			require.Contains(t, row.Actions, "pay_balance")
			require.Empty(t, s.read(c).TicketURL)
		} else {
			require.Zero(t, row.Due)
			require.NotContains(t, row.Actions, "pay_balance")
			require.NotEmpty(t, s.read(c).TicketURL)
		}
	}
}
