package integration

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestCashierSelection(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	a, b := s.loginAtBath(int(d.BathID), "cashier"), s.loginAtBath(int(d.BathID), "cashier")
	seats := s.find(d.ID, 2)
	sel := seats
	sel.ResourceIDs = seats.ResourceIDs[:1]
	sel.Guests = []map[string]any{{"age": 30, "count": 1}}
	web := s.create(sel)
	const picks = "/api/v1/admin/cashier/picks"
	const holds = "/api/v1/admin/cashier/holds"
	type pick struct {
		ID      string
		Expires time.Time `json:"expires_at"`
	}
	body := func(ids []string, prev string) map[string]any {
		v := map[string]any{"department_id": d.ID, "starts_at": sel.StartsAt, "ends_at": sel.EndsAt, "resource_ids": ids}
		if prev != "" {
			v["previous_id"] = prev
		}
		return v
	}
	var first, other, updated pick
	key := uuid.NewString()
	s.call("POST", picks, a, key, body(sel.ResourceIDs, ""), 200, &first)
	require.NotEmpty(t, first.ID)
	var preview struct {
		Can   bool `json:"can_block"`
		Total int
	}
	const blocks = "/api/v1/admin/resource-blocks"
	block := body(sel.ResourceIDs, "")
	s.call("POST", blocks+"/preview", s.admin, "", block, 200, &preview)
	require.False(t, preview.Can)
	require.Equal(t, 1, preview.Total)
	block["reason"] = "Проверка пересечения"
	s.call("POST", blocks, s.admin, "", block, 409, nil)
	s.call("POST", picks, a, key, body(sel.ResourceIDs, ""), 200, &updated)
	require.Equal(t, first, updated)
	s.call("POST", picks, b, "", body(sel.ResourceIDs, ""), 409, nil)
	s.call("POST", picks, b, "", body([]string{}, first.ID), 409, nil)
	s.call("POST", "/api/v1/orders/"+web.Order.ID+"/hold", web.Token, "", map[string]any{}, 409, nil)
	require.Equal(t, seats.ResourceIDs[1:], s.find(d.ID, 1).ResourceIDs)
	s.call("POST", picks, b, "", body(seats.ResourceIDs[1:], ""), 200, &other)
	s.call("POST", picks, a, "", body(seats.ResourceIDs, first.ID), 409, nil)
	s.call("POST", picks, b, "", body([]string{}, other.ID), 200, nil)
	s.call("POST", picks, a, "", body(seats.ResourceIDs, first.ID), 200, &updated)
	require.Equal(t, first.Expires, updated.Expires)
	s.call("POST", picks, a, "", body(sel.ResourceIDs, updated.ID), 200, &updated)
	sale := map[string]any{"pick_id": updated.ID, "selection": sel, "expected_amount_kopecks": web.Order.Amount, "buyer": map[string]string{"name": "Тест", "phone": "+79000000011"}}
	s.call("POST", holds, b, "", sale, 409, nil)
	sale["expected_amount_kopecks"] = web.Order.Amount + 1
	s.call("POST", holds, a, "", sale, 409, nil)
	s.call("POST", picks, b, "", body(sel.ResourceIDs, ""), 409, nil)
	sale["expected_amount_kopecks"] = web.Order.Amount
	var held staffOrderView
	key = uuid.NewString()
	s.call("POST", holds, a, key, sale, 201, &held)
	s.call("POST", holds, a, key, sale, 201, nil)
	s.call("POST", picks, b, "", body(sel.ResourceIDs, ""), 409, nil)
	s.call("POST", holds+"/"+held.ID+"/release", a, "", map[string]any{"version": held.Version}, 200, nil)
	s.call("POST", picks, b, "", body(sel.ResourceIDs, ""), 200, &other)
	_, err := s.db.Exec(context.Background(), "UPDATE cashier_picks SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", other.ID)
	require.NoError(t, err)
	sale["pick_id"] = other.ID
	s.call("POST", holds, b, "", sale, 409, nil)
	s.hold(web)
	s.release(web)
}
