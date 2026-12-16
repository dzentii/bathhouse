package integration

import (
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestConcurrentSalesOpening(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "session")
	sel := s.find(d.ID, 1)
	const buyers = 8
	var drafts [buyers]created
	var ids []string
	for i := range drafts {
		drafts[i] = s.create(sel)
		ids = append(ids, drafts[i].Order.ID)
	}
	path := "/api/v1/admin/departments/" + d.ID + "/booking-policy"
	var policy map[string]any
	s.call("GET", path, s.admin, "", nil, 200, &policy)
	s.call("PATCH", path, s.admin, "", map[string]any{"version": policy["version"], "online_sales_enabled": false, "sales_pause_reason": "Проверка начала продаж"}, 200, &policy)
	hold := func(c created) string { return "/api/v1/orders/" + c.Order.ID + "/hold" }
	s.call("POST", hold(drafts[0]), drafts[0].Token, "", map[string]any{}, 409, nil)
	s.call("PATCH", path, s.admin, "", map[string]any{"version": policy["version"], "sales_paused_until": time.Now().UTC().Add(2 * time.Second)}, 200, &policy)
	require.Eventually(t, func() bool {
		var published map[string]any
		s.call("GET", "/api/v1/departments/"+d.ID+"/booking-config", "", "", nil, 200, &published)
		return published["online_sales_enabled"] == true
	}, 8*time.Second, 100*time.Millisecond)
	var codes [buyers]int
	var errs [buyers]error
	var keys [buyers]string
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, draft := range drafts {
		keys[i] = uuid.NewString()
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			codes[i], _, errs[i] = s.raw("POST", hold(draft), draft.Token, keys[i], map[string]any{})
		}()
	}
	begin := time.Now()
	close(start)
	wg.Wait()
	t.Logf("%d simultaneous holds in %s", buyers, time.Since(begin))
	winner := -1
	for i, code := range codes {
		require.NoError(t, errs[i])
		if code == 200 {
			require.Equal(t, -1, winner)
			winner = i
		} else {
			require.Equal(t, 409, code)
		}
	}
	require.NotEqual(t, -1, winner)
	c := drafts[winner]
	s.call("POST", hold(c), c.Token, keys[winner], map[string]any{}, 200, nil)
	var count int
	require.NoError(t, s.db.QueryRow(t.Context(), "SELECT count(*) FROM allocations WHERE active AND order_id=ANY($1::uuid[])", ids).Scan(&count))
	require.Equal(t, 1, count)
	s.release(c)
}
