package integration

import (
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"testing"
	"time"
)

func TestEmployeeConcurrentRecovery(t *testing.T) {
	s := newSuite(t)
	s.login()
	name := "recover-" + uuid.NewString()
	var e employeeView
	s.call("POST", "/api/v1/admin/employees", s.admin, "", map[string]any{"username": name, "display_name": "Тест", "role": "manager", "bath_ids": []int{}, "password": uuid.NewString()}, 201, &e)
	path := "/api/v1/admin/employees/" + e.ID
	race := func(method, path, token string, bodies [2]map[string]any, ok, bad int) int {
		type result struct {
			index, status int
			err           error
		}
		start := make(chan struct{})
		done := make(chan result, 2)
		for i := range 2 {
			go func() {
				<-start
				status, _, headers, err := s.rawResponse(method, path, token, "", bodies[i])
				if status == 429 && headers.Get("Retry-After") != "" {
					time.Sleep(time.Minute)
					status, _, err = s.raw(method, path, token, "", bodies[i])
				}
				done <- result{i, status, err}
			}()
		}
		close(start)
		a, b := <-done, <-done
		require.NoError(t, a.err)
		require.NoError(t, b.err)
		require.ElementsMatch(t, []int{ok, bad}, []int{a.status, b.status})
		if a.status == ok {
			return a.index
		}
		return b.index
	}
	resets := [2]map[string]any{{"version": e.Version, "password": uuid.NewString()}, {"version": e.Version, "password": uuid.NewString()}}
	winner := race("PATCH", path, s.admin, resets, 200, 409)
	temp := resets[winner]["password"]
	attempts := [2]map[string]any{{"username": name, "password": temp, "new_password": uuid.NewString()}, {"username": name, "password": temp, "new_password": uuid.NewString()}}
	winner = race("POST", "/api/v1/admin/sessions", "", attempts, 201, 401)
	s.call("POST", "/api/v1/admin/sessions", "", "", map[string]any{"username": name, "password": attempts[winner]["new_password"]}, 201, nil)
	s.call("POST", "/api/v1/admin/sessions", "", "", map[string]any{"username": name, "password": attempts[1-winner]["new_password"]}, 401, nil)
	var after employeeView
	s.call("GET", path, s.admin, "", nil, 200, &after)
	require.Equal(t, e.Version+2, after.Version)
	expired := uuid.NewString()
	for _, change := range []map[string]any{{"password": expired}, {"active": false}, {"active": true}} {
		change["version"] = after.Version
		s.call("PATCH", path, s.admin, "", change, 200, &after)
	}
	s.call("POST", "/api/v1/admin/sessions", "", "", map[string]any{"username": name, "password": expired, "new_password": uuid.NewString()}, 401, nil)
	s.call("PATCH", path, s.admin, "", map[string]any{"version": after.Version, "active": false}, 200, nil)
}
