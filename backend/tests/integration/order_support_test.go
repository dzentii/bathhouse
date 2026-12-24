package integration

import (
	"context"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"testing"
)

func TestOrderSupport(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	var readiness struct {
		Ready   bool
		Checked int `json:"checked_intervals"`
	}
	s.call("GET", "/api/v1/admin/departments/"+d.ID+"/readiness", s.admin, "", nil, 200, &readiness)
	require.True(t, readiness.Ready)
	require.Positive(t, readiness.Checked)
	sel := s.find(d.ID, 1)
	web := s.create(sel)
	held := s.hold(web)
	public := "/api/v1/orders/" + web.Order.ID
	admin := "/api/v1/admin/orders/" + web.Order.ID
	var pay attempt
	s.call("POST", public+"/payments", web.Token, "", paymentBody(held, "success"), 202, &pay)
	s.waitAttempt(web, pay, "accepted")
	var original staffOrderView
	s.call("GET", public, web.Token, "", nil, 200, &original)
	var preview struct {
		Difference int64 `json:"price_difference_kopecks"`
		Allowed    bool  `json:"manual_move_allowed"`
	}
	s.call("POST", admin+"/reschedule-preview", s.admin, "", map[string]any{"version": original.Version, "resource_ids": sel.ResourceIDs, "starts_at": sel.StartsAt, "ends_at": sel.EndsAt}, 200, &preview)
	require.False(t, preview.Allowed)
	require.Zero(t, preview.Difference)
	var note struct {
		ID int64 `json:"note_id"`
	}
	s.call("POST", admin+"/notes", s.admin, "", map[string]string{"text": "Встреча"}, 201, &note)
	require.Positive(t, note.ID)
	edit := map[string]any{"text": "Встреча у входа", "replaces": note.ID}
	s.call("POST", admin+"/notes", s.admin, "", edit, 201, nil)
	s.call("POST", admin+"/notes", s.admin, "", edit, 409, nil)
	var hist struct {
		Items []struct {
			Action    string
			ActorName string `json:"actor_name"`
			Details   map[string]any
		}
	}
	hist.Items = nil
	s.call("GET", admin+"/history", s.admin, "", nil, 200, &hist)
	require.NotEmpty(t, hist.Items)
	require.NotEmpty(t, hist.Items[0].ActorName)
	require.Equal(t, "Встреча у входа", hist.Items[0].Details["text"])
	var updated staffOrderView
	key := uuid.NewString()
	request := map[string]int64{"version": original.Version}
	s.call("POST", public+"/cancellation-request", "", key, request, 404, nil)
	s.call("POST", public+"/cancellation-request", web.Token, key, request, 200, &updated)
	s.call("POST", public+"/cancellation-request", web.Token, key, request, 200, nil)
	require.Equal(t, original.TicketURL, updated.TicketURL)
	require.Equal(t, "confirmed", updated.Status)
	var list struct{ Items []order }
	search := map[string]string{"ticket_id": original.Number, "issue": "cancellation_requested", "booking_source": "web"}
	s.call("POST", "/api/v1/admin/orders/search", s.admin, "", search, 200, &list)
	require.Len(t, list.Items, 1)
	s.call("POST", admin+"/cancellation-review", s.admin, "", map[string]int64{"version": updated.Version}, 200, &updated)
	s.call("POST", "/api/v1/admin/orders/search", s.admin, "", search, 200, &list)
	require.Empty(t, list.Items)
	for _, issue := range []string{"expired_hold", "payment_mismatch", "allocation_mismatch"} {
		search["issue"] = issue
		s.call("POST", "/api/v1/admin/orders/search", s.admin, "", search, 200, &list)
		require.Empty(t, list.Items)
	}
	require.Equal(t, "confirmed", s.read(web).Status)
	_, err := s.db.Exec(context.Background(), "UPDATE orders SET contact_purge_at=clock_timestamp()-interval '1 minute',access_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", original.ID)
	require.NoError(t, err)
	hist.Items = nil
	s.call("GET", admin+"/history", s.admin, "", nil, 200, &hist)
	for _, entry := range hist.Items {
		if entry.Action == "order.note" {
			require.NotContains(t, entry.Details, "text")
		}
	}
}
