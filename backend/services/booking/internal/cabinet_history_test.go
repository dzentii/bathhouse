package booking

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestRegressionCabinetHistory(t *testing.T) {
	s, _ := auditService(t)
	owner := uuid.NewString()
	ctx := context.WithValue(t.Context(), visitorKey{}, visitor{ID: owner})
	seed, _ := auditCreate(t, s, auditSelection(t, s, "b1-female-general"))
	_, err := s.DB.Exec(ctx, `INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,amount_kopecks,starts_at,ends_at,visitor_id,created_at)
 SELECT gen_random_uuid(),department_id,'draft','',gen_random_uuid()::text,'',selection,buyer,quote,amount_kopecks,starts_at,ends_at,$2,now()-n*interval '1 minute'
 FROM orders CROSS JOIN generate_series(1,10000) n WHERE id=$1`, seed.ID, owner)
	require.NoError(t, err)
	defer s.DB.Exec(context.Background(), "DELETE FROM orders WHERE visitor_id=$1", owner)
	_, err = s.DB.Exec(ctx, "ANALYZE orders")
	require.NoError(t, err)
	type page struct {
		Items []struct {
			ID string `json:"order_id"`
		} `json:"items"`
		More bool `json:"has_more"`
	}
	read := func(filter string) page {
		r := httptest.NewRequestWithContext(ctx, "GET", "/api/v1/cabinet/orders?limit=20&"+filter, nil)
		w := httptest.NewRecorder()
		s.cabinetList(w, r)
		require.Equal(t, 200, w.Code)
		var result page
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &result))
		return result
	}
	first := read("")
	require.Len(t, first.Items, 20)
	require.True(t, first.More)
	last := read("offset=9999")
	require.Len(t, last.Items, 1)
	require.False(t, last.More)
	require.NotEqual(t, first.Items[0], last.Items[0])
	require.Empty(t, read("order_id="+seed.ID).Items)
	for _, tc := range []struct {
		name, query string
		count       int
	}{{"first", "", 20}, {"deep", "offset=9999", 1}, {"filtered", "order_id=" + last.Items[0].ID, 1}} {
		started := time.Now()
		for range 10 {
			require.Len(t, read(tc.query).Items, tc.count)
		}
		t.Logf("%s mean: %s", tc.name, time.Since(started)/10)
	}
}
