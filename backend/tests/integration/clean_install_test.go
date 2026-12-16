package integration

import (
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// Run alone on a disposable development deployment with MIGRATION_DATA=clean.
// The initial state is checked before any API writes. All configuration goes through HTTP.
func TestCleanInstallationSales(t *testing.T) {
	if os.Getenv("BANYA_TEST_CLEAN_INSTALL") != "1" {
		t.Skip("requires fresh clean migrations and mock payments")
	}
	s := newSuite(t)
	var empty bool
	require.NoError(t, s.db.QueryRow(t.Context(), `SELECT EXISTS(SELECT FROM banya_clean_install)
 AND NOT EXISTS(SELECT FROM departments) AND NOT EXISTS(SELECT FROM resources)
 AND NOT EXISTS(SELECT FROM orders)`).Scan(&empty))
	require.True(t, empty)
	require.NoError(t, s.pay.QueryRow(t.Context(), "SELECT NOT EXISTS(SELECT FROM attempts)").Scan(&empty))
	require.True(t, empty)
	s.login()
	var baths struct{ Items []managedBath }
	s.call("GET", "/api/v1/admin/baths", s.admin, "", nil, 200, &baths)
	require.Empty(t, baths.Items)
	for _, mode := range []string{"session", "sauna"} {
		d := reviewDepartment(s, mode)
		var ready salesReview
		s.call("GET", fmt.Sprintf("/api/v1/admin/baths/%d/readiness", d.BathID), s.admin, "", nil, 200, &ready)
		require.Len(t, ready.Items, 1)
		require.True(t, ready.Ready && ready.Available && ready.Items[0].Ready, "%s: %v %v", mode, ready.Issues, ready.Items[0].Issues)
		var coverage struct {
			Items []struct {
				ID      string   `json:"department_id"`
				Missing []string `json:"unpriced_dates"`
				Closed  bool     `json:"no_upcoming_slots"`
			}
		}
		s.call("GET", fmt.Sprintf("/api/v1/admin/booking-coverage?bath_id=%d&days=90", d.BathID), s.admin, "", nil, 200, &coverage)
		require.Len(t, coverage.Items, 1)
		require.Equal(t, d.ID, coverage.Items[0].ID)
		require.Empty(t, coverage.Items[0].Missing)
		require.False(t, coverage.Items[0].Closed)
		var sel selection
		if mode == "session" {
			sel = s.find(d.ID, 1)
		} else {
			loc, err := time.LoadLocation("Asia/Yekaterinburg")
			require.NoError(t, err)
			day := s.now.In(loc).AddDate(0, 0, 1)
			start := time.Date(day.Year(), day.Month(), day.Day(), 12, 30, 0, 0, loc)
			var layout struct{ Resources []resource }
			s.call("GET", "/api/v1/departments/"+d.ID+"/resources", "", "", nil, 200, &layout)
			require.Len(t, layout.Resources, 1)
			sel = selection{DepartmentID: d.ID, ResourceIDs: []string{layout.Resources[0].ID}, StartsAt: start, EndsAt: start.Add(time.Hour), Guests: []map[string]any{{"age": 30, "count": 1}}}
		}
		var price quote
		s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
		require.EqualValues(t, 100000, price.Amount)
		c := s.create(sel)
		h := s.hold(c)
		path := "/api/v1/orders/" + c.Order.ID + "/payments"
		key := uuid.NewString()
		var a, replay attempt
		body := paymentBody(h, "success")
		s.call("POST", path, c.Token, key, body, 202, &a)
		s.call("POST", path, c.Token, key, body, 200, &replay)
		require.NotEmpty(t, a.ID)
		require.Equal(t, a.ID, replay.ID)
		s.waitAttempt(c, a, "accepted")
		o := s.read(c)
		require.Equal(t, "confirmed", o.Status)
		require.Equal(t, price.Amount, o.Amount)
		require.NotEmpty(t, o.TicketURL)
		t.Log(mode, "ready, priced, confirmed, ticket issued")
	}
}
