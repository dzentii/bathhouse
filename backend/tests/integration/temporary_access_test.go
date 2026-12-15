package integration

import (
	"fmt"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"testing"
	"time"
)

func TestTemporaryBathAccess(t *testing.T) {
	s := newSuite(t)
	s.login()
	target := reviewDepartment(s, "session")
	permanent := reviewDepartment(s, "session")
	user, pw := "temp-"+uuid.NewString(), uuid.NewString()
	var e employeeView
	s.call("POST", "/api/v1/admin/employees", s.admin, "", map[string]any{"username": user, "password": pw, "role": "manager", "display_name": "Тест", "bath_ids": []int{permanent.BathID}}, 201, &e)
	path := "/api/v1/admin/employees/" + e.ID
	login := func() string {
		var r struct {
			Token string `json:"access_token"`
		}
		s.call("POST", "/api/v1/admin/sessions", "", "", map[string]string{"username": user, "password": pw}, 201, &r)
		return r.Token
	}
	access := func(token string, bath int, code int) {
		s.call("GET", fmt.Sprintf("/api/v1/admin/baths/%d/readiness", bath), token, "", nil, code, nil)
	}
	patch := func(fields map[string]any, code int) {
		fields["version"] = e.Version
		var updated employeeView
		s.call("PATCH", path, s.admin, "", fields, code, &updated)
		if code == 200 {
			require.Equal(t, e.Version+1, updated.Version)
			e = updated
		}
	}
	token := login()
	access(token, target.BathID, 404)
	s.call("PATCH", path, token, "", map[string]any{"version": e.Version, "revoke_sessions": true}, 403, nil)
	grant := func(id int, until time.Time) map[string]any {
		return map[string]any{"temporary_access": map[string]any{"bath_ids": []int{id}, "starts_at": time.Now().Add(-time.Hour), "ends_at": until}}
	}
	patch(grant(target.BathID, time.Now().Add(-time.Minute)), 400)
	patch(grant(permanent.BathID, time.Now().Add(time.Hour)), 400)
	until := time.Now().Add(5 * time.Second)
	patch(grant(target.BathID, until), 200)
	access(token, permanent.BathID, 401)
	token = login()
	access(token, target.BathID, 200)
	time.Sleep(time.Until(until.Add(100 * time.Millisecond)))
	access(token, target.BathID, 404)
	access(token, permanent.BathID, 200)
	second := login()
	patch(map[string]any{"revoke_sessions": true}, 200)
	for _, tok := range []string{token, second} {
		access(tok, permanent.BathID, 401)
	}
	token = login()
	access(token, permanent.BathID, 200)
	patch(grant(target.BathID, time.Now().Add(time.Hour)), 200)
	patch(map[string]any{"clear_temporary_access": true}, 200)
	token = login()
	access(token, target.BathID, 404)
	var events struct{ Items []struct{ Action string } }
	s.call("GET", "/api/v1/admin/security-events?employee_id="+e.ID+"&action=employee.sessions_revoked", s.admin, "", nil, 200, &events)
	require.Len(t, events.Items, 1)
	patch(map[string]any{"active": false}, 200)
}
