package integration

import (
	"context"
	"fmt"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"slices"
	"testing"
	"time"
)

func TestLayoutPublication(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	path := "/api/v1/admin/departments/" + d.ID + "/layout"
	public := "/api/v1/departments/" + d.ID + "/resources"
	type plan struct {
		Version   int
		Resources []struct {
			ID, Label, Row, Comment       string
			X, Y, Width, Height, Rotation int
		}
		Elements []struct{ Kind string }
	}
	type revision struct {
		Version  int `json:"version"`
		Revision int `json:"revision"`
	}
	var state struct {
		Published plan
		Draft     *struct {
			Plan     plan
			Revision int
		}
	}
	s.call("GET", path, "", "", nil, 401, nil)
	s.call("GET", path, s.admin, "", nil, 200, &state)
	require.Nil(t, state.Draft)
	original := state.Published
	original.Resources = slices.Clone(original.Resources)
	require.Len(t, original.Resources, 2)
	sel := s.find(d.ID, 1)
	seat := map[string]any{"id": sel.ResourceIDs[0], "x": 90, "y": 110, "row": "А", "rotation": 90, "width": 30, "height": 40}
	wall := map[string]any{"id": "w1", "kind": "wall", "x": 400, "y": 300, "width": 400, "height": 10}
	added := map[string]any{"label": "75", "row": "Б", "comment": "Рядом с окном", "x": 120, "y": 160, "width": 30, "height": 40}
	patch := map[string]any{"version": original.Version, "revision": 0, "resources": []any{seat, added}, "elements": []any{wall}}
	var rev, replayed revision
	key := uuid.NewString()
	s.call("PATCH", path+"/draft", s.admin, key, patch, 200, &rev)
	s.call("PATCH", path+"/draft", s.admin, key, patch, 200, &replayed)
	require.Equal(t, rev, replayed)
	require.Positive(t, rev.Revision)
	s.call("PATCH", path+"/draft", s.admin, "", patch, 409, nil)
	s.call("GET", path, s.admin, "", nil, 200, &state)
	require.NotNil(t, state.Draft)
	require.Len(t, state.Draft.Plan.Resources, 3)
	require.Equal(t, "wall", state.Draft.Plan.Elements[0].Kind)
	var live plan
	s.call("GET", public, "", "", nil, 200, &live)
	require.Equal(t, original, live)
	const picks = "/api/v1/admin/cashier/picks"
	var pick struct{ ID string }
	pickBody := map[string]any{"department_id": d.ID, "starts_at": sel.StartsAt, "ends_at": sel.EndsAt, "resource_ids": sel.ResourceIDs}
	s.call("POST", picks, s.admin, "", pickBody, 200, &pick)
	s.call("POST", path+"/publish", s.admin, "", rev, 409, nil)
	pickBody["resource_ids"], pickBody["previous_id"] = []string{}, pick.ID
	s.call("POST", picks, s.admin, "", pickBody, 200, nil)
	heldOrder := s.create(sel)
	s.hold(heldOrder)
	t.Cleanup(func() { s.release(heldOrder) })
	s.call("POST", path+"/publish", s.admin, "", rev, 409, nil)
	s.call("GET", public, "", "", nil, 200, &live)
	require.Equal(t, original, live)
	s.call("POST", path+"/discard", s.admin, "", rev, 200, nil)
	for _, other := range original.Resources {
		if other.ID != sel.ResourceIDs[0] {
			seat["id"] = other.ID
		}
	}
	s.call("PATCH", path+"/draft", s.admin, "", patch, 200, &rev)
	key = uuid.NewString()
	s.call("POST", path+"/publish", s.admin, key, rev, 200, nil)
	s.call("POST", path+"/publish", s.admin, key, rev, 200, nil)
	s.call("GET", public, "", "", nil, 200, &live)
	require.Equal(t, original.Version+1, live.Version)
	require.Len(t, live.Resources, 3)
	require.Len(t, live.Elements, 1)
	require.Equal(t, "Б", live.Resources[2].Row)
	require.Empty(t, live.Resources[2].Comment)
	s.call("GET", path, s.admin, "", nil, 200, &state)
	require.Equal(t, "Рядом с окном", state.Published.Resources[2].Comment)
	for _, a := range live.Resources {
		if a.ID == seat["id"] {
			require.Equal(t, "А", a.Row)
			require.Equal(t, 90, a.Rotation)
			require.Equal(t, 90, a.X)
		}
	}
	s.call("GET", path, s.admin, "", nil, 200, &state)
	require.Nil(t, state.Draft)
	state.Published.Resources[2].Comment = ""
	require.Equal(t, live, state.Published)
	// An edit through the original resource API invalidates the base version.
	s.call("PATCH", path+"/draft", s.admin, "", map[string]any{"version": live.Version, "revision": 0, "elements": []any{}}, 200, &rev)
	s.call("POST", "/api/v1/admin/departments/"+d.ID+"/resources", s.admin, "", map[string]any{"scheme_version": live.Version, "label": "91", "x": 400, "y": 500}, 201, nil)
	s.call("POST", path+"/publish", s.admin, "", rev, 409, nil)
	rev.Version++
	s.call("POST", path+"/publish", s.admin, "", rev, 409, nil)
	s.call("POST", path+"/discard", s.admin, "", rev, 200, nil)
	s.call("GET", public, "", "", nil, 200, &live)
	require.Len(t, live.Resources, 4)
	require.Len(t, live.Elements, 1)

	s.call("GET", path+"/versions", s.admin, "", nil, 200, nil)
	var previous plan
	s.call("GET", path+"/versions/"+fmt.Sprint(original.Version), s.admin, "", nil, 200, &previous)
	require.Equal(t, original, previous)
	s.call("PATCH", path+"/draft", s.admin, "", map[string]any{"version": live.Version, "revision": 0, "template": map[string]any{"department_id": d.ID, "version": original.Version}}, 200, &rev)
	s.call("GET", path, s.admin, "", nil, 200, &state)
	require.NotNil(t, state.Draft)
	require.Len(t, state.Draft.Plan.Resources, 4)
	require.Empty(t, state.Draft.Plan.Elements)
	var scheduled struct {
		At time.Time `json:"publish_at"`
	}
	s.call("POST", path+"/publish", s.admin, "", map[string]any{"version": rev.Version, "revision": rev.Revision, "publish_on": "first_free"}, 200, &scheduled)
	require.True(t, scheduled.At.After(s.now))
	_, err := s.db.Exec(context.Background(), "UPDATE scheduled_layouts SET publish_at=now()-interval '1 minute' WHERE department_id=$1", d.ID)
	require.NoError(t, err)
	require.Eventually(t, func() bool {
		var done bool
		return s.db.QueryRow(context.Background(), "SELECT NOT EXISTS(SELECT FROM scheduled_layouts WHERE department_id=$1)", d.ID).Scan(&done) == nil && done
	}, 15*time.Second, 250*time.Millisecond)
	s.call("GET", public, "", "", nil, 200, &live)
	require.Empty(t, live.Elements)
	require.Len(t, live.Resources, 4)
}
