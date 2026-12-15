package integration

import (
	"encoding/json"
	"testing"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestShiftLostResponse(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	type result struct {
		status int
		data   []byte
		replay bool
		err    error
	}
	// Two terminals can retry an operation while the first response is in flight.
	race := func(path, key string, body any, expected int) shiftView {
		t.Helper()
		ready := make(chan struct{})
		done := make(chan result, 2)
		for range 2 {
			go func() {
				<-ready
				status, data, h, err := s.rawResponse("POST", path, s.admin, key, body)
				done <- result{status, data, h.Get("Idempotency-Replayed") == "true", err}
			}()
		}
		close(ready)
		a, b := <-done, <-done
		for _, v := range []result{a, b} {
			require.NoError(t, v.err)
			require.Equal(t, expected, v.status)
		}
		require.NotEqual(t, a.replay, b.replay)
		require.JSONEq(t, string(a.data), string(b.data))
		var shift shiftView
		require.NoError(t, json.Unmarshal(a.data, &shift))
		return shift
	}
	openKey, closeKey := uuid.NewString(), uuid.NewString()
	opening := map[string]any{"bath_id": d.BathID, "opening_kopecks": 500}
	opened := race(shifts, openKey, opening, 201)
	path := shifts + "/" + opened.ID
	closing := map[string]any{"version": opened.Version, "actual_kopecks": 500}
	closed := race(path+"/close", closeKey, closing, 200)
	require.Equal(t, opened.ID, closed.ID)
	require.Equal(t, opened.Version+1, closed.Version)
	s.login()
	var replay shiftView
	s.call("POST", path+"/close", s.admin, closeKey, closing, 200, &replay)
	require.Equal(t, closed, replay)
	s.call("POST", path+"/close", s.admin, closeKey, map[string]any{"version": opened.Version, "actual_kopecks": 501}, 409, nil)
	var count int
	require.NoError(t, s.db.QueryRow(t.Context(), "SELECT count(*) FROM audit WHERE entity_id=$1 AND action IN ('shift.opened','shift.closed')", opened.ID).Scan(&count))
	require.Equal(t, 2, count)
	// A delayed retry after the receipt retention window cannot open another shift.
	_, err := s.db.Exec(t.Context(), `UPDATE api_requests SET expires_at=now()-interval '1 second' WHERE scope LIKE 'shift:%' AND key_hash IN ($1,$2)`, platform.Hash(openKey), platform.Hash(closeKey))
	require.NoError(t, err)
	s.call("POST", shifts, s.admin, openKey, opening, 409, nil)
	s.call("POST", path+"/close", s.admin, closeKey, closing, 409, nil)
}
