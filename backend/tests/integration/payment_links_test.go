package integration

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPaymentLinks(t *testing.T) {
	s := newSuite(t)
	s.login()
	d := reviewDepartment(s, "sauna")
	sel := s.find(d.ID, 1)
	var price quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
	body := map[string]any{"selection": sel, "buyer": map[string]string{"name": "Иван", "phone": "+79000000043"}, "expected_amount_kopecks": price.Amount}
	type link struct {
		ID   string `json:"order_id"`
		Path string `json:"payment_path"`
	}
	const base = "/api/v1/admin/orders/"
	newLink := func() link {
		var l, again link
		key := uuid.NewString()
		s.call("POST", base+"payment-links", s.admin, key, body, 201, &l)
		s.call("POST", base+"payment-links", s.admin, key, body, 201, &again)
		require.True(t, l == again && strings.HasPrefix(l.Path, "/payment/"+l.ID+"#claim="))
		return l
	}
	preview := map[string]any{"department_id": d.ID, "starts_at": sel.StartsAt, "ends_at": sel.EndsAt, "resource_ids": sel.ResourceIDs}
	const blocks = "/api/v1/admin/resource-blocks"
	var page struct {
		Can     bool  `json:"can_block"`
		Version int64 `json:"scheme_version"`
		Items   []struct{ ID, Kind string }
	}
	s.call("POST", blocks+"/preview", s.admin, "", preview, 200, &page)
	require.True(t, page.Can)
	preview["scheme_version"] = page.Version + 1
	preview["reason"] = "Ремонт"
	s.call("POST", blocks, s.admin, "", preview, 409, nil)
	delete(preview, "scheme_version")
	delete(preview, "reason")
	expired := newLink()
	_, err := s.db.Exec(context.Background(), `UPDATE orders SET held_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`, expired.ID)
	require.NoError(t, err)
	s.call("POST", "/api/v1/orders/"+expired.ID+"/claim", "", "", map[string]string{"secret": strings.Split(expired.Path, "#claim=")[1]}, 404, nil)
	s.call("POST", blocks+"/preview", s.admin, "", preview, 200, &page)
	require.True(t, page.Can)
	// A claim queued behind an order lock must not outlive its deadline.
	delayed := newLink()
	ctx := t.Context()
	_, err = s.db.Exec(ctx, "UPDATE orders SET pay_until=clock_timestamp()+interval '2 seconds' WHERE id=$1", delayed.ID)
	require.NoError(t, err)
	blocker, err := s.db.Begin(ctx)
	require.NoError(t, err)
	defer blocker.Rollback(context.Background())
	_, err = blocker.Exec(ctx, "SELECT id FROM orders WHERE id=$1 FOR UPDATE", delayed.ID)
	require.NoError(t, err)
	response := make(chan int, 1)
	go func() {
		code, _, _, _ := s.rawResponse("POST", "/api/v1/orders/"+delayed.ID+"/claim", "", uuid.NewString(), map[string]string{"secret": strings.Split(delayed.Path, "#claim=")[1]})
		response <- code
	}()
	require.Eventually(t, func() bool {
		var waiting bool
		// Refresh the activity snapshot if the request acquired a new connection.
		if _, e := blocker.Exec(ctx, "SELECT pg_stat_clear_snapshot()"); e != nil {
			return false
		}
		return blocker.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)) AND query LIKE '%payment_links%')`).Scan(&waiting) == nil && waiting
	}, 1500*time.Millisecond, 20*time.Millisecond)
	_, err = blocker.Exec(ctx, "SELECT pg_sleep(greatest(0,extract(epoch from pay_until-clock_timestamp()))+0.02) FROM orders WHERE id=$1", delayed.ID)
	require.NoError(t, err)
	require.NoError(t, blocker.Commit(ctx))
	require.Equal(t, 404, <-response)
	var unused bool
	require.NoError(t, s.db.QueryRow(ctx, "SELECT access_hash='' AND claimed_at IS NULL FROM orders JOIN payment_links ON order_id=id WHERE id=$1", delayed.ID).Scan(&unused))
	require.True(t, unused)
	_, err = s.db.Exec(ctx, "UPDATE orders SET held_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", delayed.ID)
	require.NoError(t, err)
	for _, revoke := range []bool{true, false} {
		l := newLink()
		path := "/api/v1/orders/" + l.ID
		secret := map[string]string{"secret": strings.Split(l.Path, "#claim=")[1]}
		s.call("POST", blocks+"/preview", s.admin, "", preview, 200, &page)
		require.False(t, page.Can)
		require.Len(t, page.Items, 1)
		require.Equal(t, l.ID, page.Items[0].ID)
		require.Equal(t, "held", page.Items[0].Kind)
		var o staffOrderView
		s.call("GET", base+l.ID, s.admin, "", nil, 200, &o)
		if revoke {
			s.call("POST", base+l.ID+"/revoke-link", s.admin, "", map[string]int64{"version": o.Version}, 200, nil)
			s.call("POST", path+"/claim", "", "", secret, 404, nil)
			continue
		}
		s.call("POST", path+"/claim", "", "", map[string]string{"secret": strings.Repeat("0", 64)}, 404, nil)
		key := uuid.NewString()
		var c, again created
		s.call("POST", path+"/claim", "", key, secret, 200, &c)
		s.call("POST", path+"/claim", "", key, secret, 200, &again)
		require.True(t, c.Token != "" && c.Token == again.Token)
		s.call("POST", path+"/claim", "", "", secret, 404, nil)
		s.call("GET", base+l.ID, s.admin, "", nil, 200, &o)
		s.call("POST", base+l.ID+"/revoke-link", s.admin, "", map[string]int64{"version": o.Version}, 409, nil)
		var a attempt
		s.call("POST", path+"/payments", c.Token, "", paymentBody(held{Order: c.Order}, "success"), 202, &a)
		s.waitAttempt(c, a, "accepted")
		var paid struct {
			At time.Time `json:"confirmed_at"`
		}
		s.call("GET", path, c.Token, "", nil, 200, &paid)
		require.False(t, paid.At.IsZero())
		s.call("POST", blocks+"/preview", s.admin, "", preview, 200, &page)
		require.Len(t, page.Items, 1)
		require.Equal(t, "confirmed", page.Items[0].Kind)
		for i := 0; i < 2; i++ {
			from := paid.At.Add(time.Duration(i-1) * time.Microsecond)
			params := url.Values{"department_id": {d.ID}, "from": {from.Format(time.RFC3339Nano)}, "until": {from.Add(time.Microsecond).Format(time.RFC3339Nano)}}
			var report struct {
				Count  int
				Amount int64 `json:"amount_kopecks"`
			}
			s.call("GET", "/api/v1/admin/reports/sales?"+params.Encode(), s.admin, "", nil, 200, &report)
			require.Equal(t, i, report.Count)
			require.Equal(t, int64(i)*price.Amount, report.Amount)
		}
	}
}
