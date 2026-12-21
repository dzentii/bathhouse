package integration

import (
	"net/url"
	"strconv"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestSlotChannels(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	manager := s.loginAtBath(int(d.BathID), "manager")
	cashier := s.loginAtBath(int(d.BathID), "cashier")
	sel := s.find(d.ID, 1)
	loc, _ := time.LoadLocation("Asia/Yekaterinburg")
	date := sel.StartsAt.In(loc).Format(time.DateOnly)
	path := "/api/v1/admin/schedules/" + d.ID
	set := func(channel string, status int) {
		var cfg struct {
			Version  int `json:"schedule_version"`
			Schedule map[string]any
		}
		s.call("GET", path, manager, "", nil, 200, &cfg)
		slot := map[string]string{"start": "10:00", "end": "11:00", "gender": "mixed"}
		if channel != "" {
			slot["channel"] = channel
		}
		cfg.Schedule["exceptions"] = map[string]any{date: []any{slot}}
		s.call("PUT", path, manager, "", map[string]any{"version": cfg.Version, "schedule": cfg.Schedule}, status, nil)
	}
	available := func(channel, state string, count int) {
		var a struct {
			Items []struct {
				Channel   string
				Resources []resource
				Counter   []string `json:"counter_available_ids"`
			}
		}
		s.call("GET", "/api/v1/departments/"+d.ID+"/availability?date="+date, "", "", nil, 200, &a)
		require.Len(t, a.Items, 1)
		require.Equal(t, channel, a.Items[0].Channel)
		require.Equal(t, state, a.Items[0].Resources[0].State)
		require.Len(t, a.Items[0].Counter, count)
	}
	set("invalid", 400)
	set("online", 200)
	available("online", "free", 0)
	body := map[string]any{"selection": sel, "buyer": map[string]string{"name": "Иван", "phone": "+79000000043"}, "expected_amount_kopecks": 100000}
	const holds = "/api/v1/admin/cashier/holds"
	s.call("POST", holds, cashier, "", body, 409, nil)
	c := s.create(sel)
	s.hold(c)
	s.release(c)
	set("counter", 200)
	available("counter", "blocked", 2)
	// A counter interval must not lift a manual block or an online-only seat rule.
	var block struct {
		ID      string
		Version int
	}
	const blocks = "/api/v1/admin/resource-blocks"
	s.call("POST", blocks, manager, "", map[string]any{"department_id": d.ID, "resource_ids": sel.ResourceIDs, "starts_at": sel.StartsAt, "ends_at": sel.EndsAt, "reason": "Проверка канала"}, 201, &block)
	available("counter", "blocked", 1)
	s.call("POST", holds, cashier, "", body, 409, nil)
	s.call("DELETE", blocks+"/"+block.ID+"?version="+strconv.Itoa(block.Version), manager, "", nil, 200, nil)
	policy := "/api/v1/admin/departments/" + d.ID + "/booking-policy"
	var settings map[string]any
	s.call("GET", policy, s.admin, "", nil, 200, &settings)
	for _, ids := range [][]string{sel.ResourceIDs, {}} {
		s.call("PATCH", policy, s.admin, "", map[string]any{"version": settings["version"], "online_resource_ids": ids}, 200, &settings)
		available("counter", "blocked", 2-len(ids))
		if len(ids) > 0 {
			s.call("POST", holds, cashier, "", body, 409, nil)
		}
	}
	s.call("POST", "/api/v1/orders", "", "", map[string]any{"selection": sel, "buyer": body["buyer"]}, 409, nil)
	var sale staffOrderView
	s.call("POST", holds, cashier, "", body, 201, &sale)
	available("counter", "held", 1)
	s.call("POST", holds+"/"+sale.ID+"/release", cashier, "", map[string]any{"version": sale.Version}, 200, nil)
	set("", 200)
	available("", "free", 0)
	history := "/api/v1/admin/departments/" + d.ID + "/history?scope=cashier"
	var page struct {
		Items  []map[string]any
		Before string `json:"next_before"`
		ID     string `json:"next_before_id"`
	}
	s.call("GET", history+"&limit=1", manager, "", nil, 200, &page)
	require.Len(t, page.Items, 1)
	e := page.Items[0]
	require.Equal(t, "order.cashier_released", e["action"])
	require.Equal(t, sale.ID, e["entity_id"])
	require.NotContains(t, e, "details")
	require.NotEmpty(t, page.Before)
	s.call("GET", history+"&actor_id="+e["actor_id"].(string)+"&before="+url.QueryEscape(page.Before)+"&before_id="+url.QueryEscape(page.ID), manager, "", nil, 200, &page)
	require.Len(t, page.Items, 1)
	require.Equal(t, "order.cashier_held", page.Items[0]["action"])
	s.call("GET", history, cashier, "", nil, 403, nil)
	s.call("GET", "/api/v1/admin/departments/b1-male-general/history?scope=cashier", manager, "", nil, 404, nil)
}
