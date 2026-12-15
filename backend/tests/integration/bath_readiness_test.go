package integration

import (
	"context"
	"fmt"
	"github.com/stretchr/testify/require"
	"testing"
)

type salesReview struct {
	Active, Ready bool
	Available     bool `json:"has_availability"`
	Version       int64
	Issues        []string
	Items         []struct {
		Active, Ready bool
		Issues        []string
		Orders        int `json:"active_orders"`
		Version       int64
	}
}

func TestBathArchiveReadiness(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	bath := fmt.Sprintf("/api/v1/admin/baths/%d", d.BathID)
	dep := "/api/v1/admin/departments/" + d.ID
	inspect := func() salesReview {
		var v salesReview
		s.call("GET", bath+"/readiness", s.admin, "", nil, 200, &v)
		require.Len(t, v.Items, 1)
		return v
	}
	initial := inspect()
	require.True(t, initial.Ready)
	require.True(t, initial.Available)
	first := s.create(s.find(d.ID, 1))
	h := s.hold(first)
	var a attempt
	s.call("POST", "/api/v1/orders/"+first.Order.ID+"/payments", first.Token, "", paymentBody(h, "success"), 202, &a)
	s.waitAttempt(first, a, "accepted")
	paid := s.read(first)
	require.NotEmpty(t, paid.TicketURL)
	other := s.create(s.find(d.ID, 1))
	require.Equal(t, 1, inspect().Items[0].Orders)
	// Keep the Booking projection behind Catalog until the attempted hold.
	ctx := context.Background()
	tx, err := s.db.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", "catalog-projection:"+d.ID)
	require.NoError(t, err)
	change := func(path string, version int64, active bool) {
		s.call("PATCH", path, s.admin, "", map[string]any{"version": version, "active": active}, 202, nil)
	}
	change(bath, initial.Version, false)
	delayed := inspect()
	require.False(t, delayed.Ready)
	require.False(t, delayed.Available)
	require.Contains(t, delayed.Items[0].Issues, "booking_mismatch")
	var rejected struct{ Error struct{ Code string } }
	s.call("POST", "/api/v1/orders/"+other.Order.ID+"/hold", other.Token, "", map[string]any{}, 409, &rejected)
	require.Equal(t, "sales_closed", rejected.Error.Code)
	require.NoError(t, tx.Rollback(ctx))
	d = s.waitDepartment(d.ID)
	require.True(t, inspect().Items[0].Active)
	require.Equal(t, paid.TicketURL, s.read(first).TicketURL)
	s.call("PATCH", bath, s.admin, "", map[string]any{"version": initial.Version, "active": true}, 409, nil)
	change(bath, delayed.Version, true)
	d = s.waitDepartment(d.ID)
	require.True(t, inspect().Ready)
	s.hold(other)
	s.release(other)
	change(dep, d.Version, false)
	s.waitDepartment(d.ID)
	require.Contains(t, inspect().Issues, "no_online_departments")
	change(bath, inspect().Version, false)
	s.waitDepartment(d.ID)
	change(bath, inspect().Version, true)
	d = s.waitDepartment(d.ID)
	archived := inspect()
	require.False(t, archived.Items[0].Active)
	require.False(t, archived.Available)
	change(dep, d.Version, true)
	s.waitDepartment(d.ID)
	restored := inspect()
	require.True(t, restored.Ready)
	require.Equal(t, 1, restored.Items[0].Orders)
	require.Equal(t, paid.TicketURL, s.read(first).TicketURL)
	require.Equal(t, paid.Amount, s.read(first).Amount)
}
