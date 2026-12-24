package integration

import (
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestEmployeeBathAccess(t *testing.T) {
	s := newSuite(t)
	s.login()
	const employees = "/api/v1/admin/employees"
	const orders = "/api/v1/admin/orders"
	const blocks = "/api/v1/admin/resource-blocks"
	const foreignDepartment = "b2-male-general"
	var employee struct {
		employeeView
		BathIDs []int32 `json:"bath_ids"`
	}
	username, password := "scope-"+uuid.NewString(), uuid.NewString()
	newEmployee := map[string]any{"username": username, "display_name": "Scope test", "password": password, "role": "admin"}
	for _, invalid := range [][]int32{{2147483647}, {1, 1}} {
		newEmployee["bath_ids"] = invalid
		s.call("POST", employees, s.admin, "", newEmployee, 400, nil)
	}
	newEmployee["bath_ids"] = []int32{2, 1}
	s.call("POST", employees, s.admin, "", newEmployee, 201, &employee)
	require.Equal(t, []int32{1, 2}, employee.BathIDs)
	path := employees + "/" + employee.ID
	login := func() string {
		t.Helper()
		var result struct {
			Token string `json:"access_token"`
		}
		s.call("POST", "/api/v1/admin/sessions", "", "", map[string]string{"username": username, "password": password}, 201, &result)
		return result.Token
	}
	setBaths := func(ids any) {
		t.Helper()
		s.call("PATCH", path, s.admin, "", map[string]any{"version": employee.Version, "bath_ids": ids}, 200, &employee)
	}
	bathIDs := func(token, query string) []int {
		t.Helper()
		var result struct{ Items []struct{ ID int } }
		s.call("GET", "/api/v1/admin/baths"+query, token, "", nil, 200, &result)
		ids := make([]int, 0, len(result.Items))
		for _, v := range result.Items {
			ids = append(ids, v.ID)
		}
		return ids
	}
	firstOrder := s.create(s.find("b1-male-general", 1)).Order
	first := firstOrder.ID
	foreign := s.find(foreignDepartment, 1)
	secondOrder := s.create(foreign).Order
	second := secondOrder.ID
	secondPath := orders + "/" + second
	wide := login()
	s.call("PATCH", "/api/v1/admin/departments/b1-male-general/layout/draft", wide, "", map[string]any{}, 403, nil)
	s.call("POST", "/api/v1/admin/departments/b1-male-general/resources", wide, "", map[string]any{}, 403, nil)
	const archive = "/api/v1/admin/reports/snapshots"
	archiveKey := uuid.NewString()
	dates := map[string]string{"from": "2026-12-01", "to": "2026-12-02"}
	var snapshot struct {
		ID    string
		Baths []int `json:"bath_ids"`
	}
	s.call("POST", archive, wide, archiveKey, dates, 201, &snapshot)
	require.Equal(t, []int{1, 2}, snapshot.Baths)
	s.call("GET", archive+"/"+snapshot.ID, wide, "", nil, 200, nil)
	require.Equal(t, []int{1, 2}, bathIDs(wide, ""))
	s.call("GET", secondPath, wide, "", nil, 200, nil)
	s.call("GET", secondPath+"/payments", wide, "", nil, 200, nil)
	s.call("PATCH", path, wide, "", map[string]any{"version": employee.Version, "bath_ids": nil}, 403, nil)

	blockKey := uuid.NewString()
	block := map[string]any{"department_id": foreignDepartment, "resource_ids": foreign.ResourceIDs, "starts_at": foreign.StartsAt, "ends_at": foreign.EndsAt, "reason": "Scope test"}
	var createdBlock struct {
		ID      string `json:"id"`
		Version int64  `json:"version"`
	}
	s.call("POST", blocks, wide, blockKey, block, 201, &createdBlock)
	t.Cleanup(func() {
		s.call("DELETE", fmt.Sprintf("%s/%s?version=%d", blocks, createdBlock.ID, createdBlock.Version), s.admin, "", nil, 200, nil)
	})
	setBaths([]int32{1})
	s.call("GET", "/api/v1/admin/me", wide, "", nil, 401, nil)
	local := login()
	s.call("GET", archive+"/"+snapshot.ID, local, "", nil, 404, nil)
	s.call("POST", archive, local, archiveKey, dates, 404, nil)
	var visible struct{ Items []struct{ ID string } }
	s.call("GET", archive+"?bath_id=2", local, "", nil, 200, &visible)
	require.Empty(t, visible.Items)
	require.Equal(t, []int{1}, bathIDs(local, "?limit=1"))
	s.call("GET", orders+"/"+first, local, "", nil, 200, nil)
	s.call("GET", orders+"/"+first+"/payments", local, "", nil, 200, nil)
	s.call("GET", "/api/v1/admin/schedules/b1-male-general", local, "", nil, 200, nil)
	for _, foreignPath := range []string{
		secondPath, secondPath + "/history", secondPath + "/payments",
		"/api/v1/admin/operations/issues?order_id=" + second,
		"/api/v1/admin/operations/issues?scope=shifts&bath_id=2",
		"/api/v1/admin/operations/issues?scope=catalog&bath_id=2",
		"/api/v1/admin/baths/2", "/api/v1/admin/baths/2/departments",
		"/api/v1/admin/departments/" + foreignDepartment,
		"/api/v1/admin/departments/" + foreignDepartment + "/history",
		"/api/v1/admin/schedules/" + foreignDepartment, "/api/v1/admin/tariffs/" + foreignDepartment,
		blocks + "?department_id=" + foreignDepartment,
	} {
		s.call("GET", foreignPath, local, "", nil, 404, nil)
	}
	var list struct{ Items []order }
	s.call("GET", orders+"?limit=1", local, "", nil, 200, &list)
	require.Len(t, list.Items, 1)
	require.Equal(t, first, list.Items[0].ID)
	s.call("GET", orders+"?limit=1&bath_id=2", local, "", nil, 200, &list)
	require.Empty(t, list.Items)
	s.call("POST", orders+"/search", local, "", map[string]any{"order_id": secondOrder.Number, "phone": "+79000000000"}, 200, &list)
	require.Empty(t, list.Items)
	s.call("POST", orders+"/search", local, "", map[string]any{"order_id": firstOrder.Number}, 200, &list)
	require.Len(t, list.Items, 1)
	s.call("POST", blocks, local, blockKey, block, 404, nil)
	s.call("POST", blocks+"/release", local, "", map[string]any{"department_id": foreignDepartment, "resource_ids": foreign.ResourceIDs, "starts_at": foreign.StartsAt, "ends_at": foreign.EndsAt}, 404, nil)
	s.call("PATCH", blocks+"/"+createdBlock.ID, local, "", map[string]any{"version": createdBlock.Version, "reason": "Denied"}, 404, nil)
	s.call("POST", orders+"/staff-bookings", local, "", map[string]any{
		"selection": foreign, "buyer": map[string]string{"name": "Scope test", "phone": "+79000000000"}, "channel": "phone", "expected_amount_kopecks": 100,
	}, 404, nil)
	s.call("POST", secondPath+"/recover", local, uuid.NewString(), map[string]any{"version": 1, "action": "release_stale", "reason": "Denied"}, 404, nil)
	s.call("POST", secondPath+"/cancel", local, "", map[string]any{"version": 1, "reason": "Denied"}, 404, nil)
	s.call("POST", "/api/v1/admin/baths", local, "", map[string]any{}, 403, nil)
	s.call("GET", "/api/v1/admin/audit", local, "", nil, 403, nil)

	setBaths([]int32{})
	require.NotNil(t, employee.BathIDs)
	require.Empty(t, bathIDs(login(), ""))
	setBaths(nil)
	require.Nil(t, employee.BathIDs)
	global := login()
	require.Equal(t, bathIDs(s.admin, ""), bathIDs(global, ""))
	s.call("GET", secondPath, global, "", nil, 200, nil)
	s.call("GET", secondPath+"/payments", global, "", nil, 200, nil)
}
