package integration

import (
	"context"
	"fmt"
	"net/url"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestFamilyPasses(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	sel := s.find(d.ID, 2)
	sel.Guests = []map[string]any{{"age": 30, "count": 2}, {"age": 7, "count": 1}, {"age": 2, "count": 1}}
	input := struct {
		selection
		Guardians []int `json:"guardian_seats"`
	}{sel, []int{2, 3}}
	s.call("POST", "/api/v1/quotes", "", "", input, 400, nil)
	input.Guardians = []int{2, 2}
	var c created
	s.call("POST", "/api/v1/orders", "", "", map[string]any{"selection": input, "buyer": map[string]string{"name": "Семья", "phone": "+79000000000"}}, 201, &c)
	h := s.hold(c)
	path := "/api/v1/orders/" + c.Order.ID
	share := path + "/guest-passes/"
	const view = "/api/v1/guest-pass"
	s.call("GET", share+"1", c.Token, "", nil, 409, nil)
	var a attempt
	s.call("POST", path+"/payments", c.Token, "", paymentBody(h, "success"), 202, &a)
	s.waitAttempt(c, a, "accepted")
	var o staffOrderView
	s.call("GET", path, c.Token, "", nil, 200, &o)
	u, err := url.Parse(o.TicketURL)
	require.NoError(t, err)
	var ticket struct {
		Seats []struct {
			Code string `json:"verification_code"`
		} `json:"seat_passes"`
		Visit struct {
			Groups []struct{ Guests int } `json:"admission_groups"`
		}
	}
	s.call("GET", u.Path, "", "", nil, 200, &ticket)
	require.Len(t, ticket.Seats, 2)
	require.Len(t, ticket.Visit.Groups, 2)
	require.Equal(t, 3, ticket.Visit.Groups[1].Guests)
	s.call("GET", share+"0", c.Token, "", nil, 409, nil)
	s.call("GET", share+"3", c.Token, "", nil, 409, nil)
	s.call("GET", share+"2", s.admin, "", nil, 404, nil)
	type secret struct {
		Token string `json:"guest_token"`
	}
	var first, second, repeat secret
	s.call("GET", share+"1", c.Token, "", nil, 200, &first)
	s.call("GET", share+"2", c.Token, "", nil, 200, &second)
	s.call("GET", share+"2", c.Token, "", nil, 200, &repeat)
	require.True(t, first.Token != second.Token && second.Token == repeat.Token)
	s.call("GET", path, second.Token, "", nil, 404, nil)
	s.call("GET", share+"1", second.Token, "", nil, 404, nil)
	s.call("GET", view, c.Token, "", nil, 404, nil)
	var guest map[string]any
	s.call("GET", view, second.Token, "", nil, 200, &guest)
	require.Len(t, guest, 14)
	require.EqualValues(t, 3, guest["guests"])
	require.Len(t, guest["labels"], 1)
	require.True(t, guest["verification_code"] == ticket.Seats[1].Code)
	for _, key := range []string{"buyer", "order_id", "ticket_url", "amount_kopecks", "visit", "seat_passes", "guests_ages"} {
		require.NotContains(t, guest, key)
	}
	_, err = s.db.Exec(context.Background(), "UPDATE orders SET starts_at=now()+interval '10 minutes',ends_at=now()+interval '70 minutes' WHERE id=$1", o.ID)
	require.NoError(t, err)
	const visit = "/api/v1/admin/tickets/visit"
	scan := map[string]any{"code": ticket.Seats[1].Code, "bath_id": d.BathID, "department_id": d.ID, "action": "enter"}
	var v struct{ Guests int }
	s.call("POST", visit, s.admin, "", scan, 200, &v)
	require.Equal(t, 3, v.Guests)
	var ops struct {
		Items []struct {
			Inside int
			Guests int `json:"inside_guests"`
		}
	}
	s.call("GET", fmt.Sprintf("/api/v1/admin/operations?bath_id=%d", d.BathID), s.admin, "", nil, 200, &ops)
	require.Len(t, ops.Items, 1)
	require.Equal(t, 1, ops.Items[0].Inside)
	require.Equal(t, 3, ops.Items[0].Guests)
	refund := "/api/v1/admin/orders/" + o.ID + "/refund"
	in := map[string]any{"version": o.Version, "seat_indices": []int{2}}
	s.call("POST", refund+"-preview", s.admin, "", in, 409, nil)
	in["seat_indices"] = []int{1}
	var p struct {
		Amount int64 `json:"refund_kopecks"`
	}
	s.call("POST", refund+"-preview", s.admin, "", in, 200, &p)
	in["expected_amount_kopecks"] = p.Amount
	s.call("POST", refund, s.admin, "", in, 200, nil)
	s.call("POST", "/api/v1/admin/tickets/verify", s.admin, "", map[string]any{"code": ticket.Seats[0].Code}, 404, nil)
	s.call("GET", view, first.Token, "", nil, 404, nil)
	s.call("GET", view, second.Token, "", nil, 200, &guest)
	require.Equal(t, true, guest["inside"])
	s.call("GET", share+"2", c.Token, "", nil, 409, nil)
	s.call("GET", u.Path+"/pdf", "", "", nil, 200, nil)
	scan["action"] = "exit"
	s.call("POST", visit, s.admin, "", scan, 200, &v)
	require.Equal(t, 3, v.Guests)
	s.call("GET", view, second.Token, "", nil, 404, nil)
}
