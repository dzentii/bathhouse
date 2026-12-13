package integration

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

type staffOrderView struct {
	order
	Version       int64           `json:"version"`
	BookingSource string          `json:"booking_source"`
	StaffActorID  string          `json:"staff_actor_id"`
	Payment       json.RawMessage `json:"payment"`
}

func TestStaffBookingLifecycle(t *testing.T) {
	s := newSuite(t)
	s.login()
	dep := reviewDepartment(s, "session")
	sel := s.find(dep.ID, 2)
	other := sel
	sel.ResourceIDs, other.ResourceIDs = sel.ResourceIDs[:1], sel.ResourceIDs[1:]
	sel.Guests = []map[string]any{{"age": 31, "count": 1}}
	other.Guests = sel.Guests
	var price quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
	body := func(target selection) map[string]any {
		return map[string]any{"selection": target, "buyer": map[string]string{"name": "Staff fixture", "phone": "+79000000043"}, "channel": "phone", "expected_amount_kopecks": price.Amount}
	}
	const path = "/api/v1/admin/orders/staff-bookings"
	s.call("POST", path, "", "", body(sel), 401, nil)
	invalidPrice := body(sel)
	invalidPrice["expected_amount_kopecks"] = price.Amount + 1
	s.call("POST", path, s.admin, "", invalidPrice, 409, nil)

	web := s.create(sel)
	webHold := "/api/v1/orders/" + web.Order.ID + "/hold"
	key := uuid.NewString()
	var codes [2]int
	var data []byte
	var errs [2]error
	var wg sync.WaitGroup
	start := make(chan struct{})
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		codes[0], data, errs[0] = s.raw("POST", path, s.admin, key, body(sel))
	}()
	go func() {
		defer wg.Done()
		<-start
		codes[1], _, errs[1] = s.raw("POST", webHold, web.Token, "", map[string]any{})
	}()
	close(start)
	wg.Wait()
	require.NoError(t, errs[0])
	require.NoError(t, errs[1])
	var first staffOrderView
	switch codes[0] {
	case http.StatusCreated:
		require.Equal(t, http.StatusConflict, codes[1])
		require.NoError(t, json.Unmarshal(data, &first))
	case http.StatusConflict:
		require.Equal(t, http.StatusOK, codes[1])
		s.release(web)
		s.call("POST", path, s.admin, key, body(sel), 201, &first)
	default:
		t.Fatalf("unexpected staff create status: %d", codes[0])
	}
	require.Equal(t, "confirmed", first.Status)
	require.Equal(t, "phone", first.BookingSource)
	require.NotEmpty(t, first.StaffActorID)
	require.Empty(t, first.TicketURL)
	adminPath := "/api/v1/admin/orders/" + first.ID
	var detail staffOrderView
	s.call("GET", adminPath, s.admin, "", nil, 200, &detail)
	require.Empty(t, detail.Payment, "staff confirmation must not create a payment summary")
	s.call("GET", "/api/v1/orders/"+first.ID, web.Token, "", nil, 404, nil)
	s.call("POST", path, s.admin, key, body(sel), 201, &detail)
	require.Equal(t, first.ID, detail.ID)
	s.call("POST", path, s.admin, key, body(other), 409, nil)

	var blocked staffOrderView
	s.call("POST", path, s.admin, "", body(other), 201, &blocked)
	move := func(version int64, target selection) map[string]any {
		return map[string]any{"version": version, "reason": "Requested by visitor", "placement": map[string]any{
			"resource_ids": target.ResourceIDs, "starts_at": target.StartsAt, "ends_at": target.EndsAt, "expected_amount_kopecks": price.Amount,
		}}
	}
	s.call("POST", adminPath+"/reschedule", s.admin, "", move(first.Version, other), 409, nil)
	s.call("GET", adminPath, s.admin, "", nil, 200, &detail)
	require.Equal(t, first.Version, detail.Version)
	require.Equal(t, sel.ResourceIDs, detail.Selection.ResourceIDs)
	stillBlocked := s.create(sel)
	s.call("POST", "/api/v1/orders/"+stillBlocked.Order.ID+"/hold", stillBlocked.Token, "", map[string]any{}, 409, nil)

	next := sel
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	next.StartsAt = sel.StartsAt.In(zone).AddDate(0, 0, 1)
	next.EndsAt = sel.EndsAt.In(zone).AddDate(0, 0, 1)
	var moved staffOrderView
	s.call("POST", adminPath+"/reschedule", s.admin, "", move(first.Version, next), 200, &moved)
	require.True(t, next.StartsAt.Equal(moved.Selection.StartsAt))
	require.Greater(t, moved.Version, first.Version)
	freshWeb := s.create(sel)
	s.hold(freshWeb)
	s.release(freshWeb)

	cancel := map[string]any{"version": moved.Version, "reason": "Visitor cancelled"}
	cancelKey := uuid.NewString()
	var cancelled staffOrderView
	s.call("POST", adminPath+"/cancel", s.admin, cancelKey, cancel, 200, &cancelled)
	require.Equal(t, "released", cancelled.Status)
	s.call("POST", adminPath+"/cancel", s.admin, cancelKey, cancel, 200, &detail)
	require.Equal(t, cancelled.Version, detail.Version)
	s.call("POST", adminPath+"/cancel", s.admin, "", cancel, 409, nil)
	nextWeb := s.create(next)
	s.hold(nextWeb)
	s.release(nextWeb)

	var history struct {
		Items []struct {
			Action string `json:"action"`
			Actor  string `json:"actor_id"`
		} `json:"items"`
	}
	s.call("GET", fmt.Sprintf("%s/history", adminPath), s.admin, "", nil, 200, &history)
	require.Len(t, history.Items, 3)
	require.Equal(t, "order.staff_cancelled", history.Items[0].Action)
	require.Equal(t, "order.staff_rescheduled", history.Items[1].Action)
	require.Equal(t, "order.staff_confirmed", history.Items[2].Action)
	for _, entry := range history.Items {
		require.Equal(t, first.StaffActorID, entry.Actor)
	}
}
