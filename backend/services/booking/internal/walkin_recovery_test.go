package booking

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestRegressionWalkinRecovery(t *testing.T) {
	s, _ := auditService(t)
	catalog := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }))
	defer catalog.Close()
	s.Config.CatalogURL = catalog.URL
	actor := platform.Admin{ID: uuid.NewString(), Role: "cashier", BathIDs: []int32{1}}
	const dep = "b1-male-general"
	key := uuid.NewString()
	request := func(a platform.Admin, k, body string, h http.HandlerFunc) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/v1/admin/walkins/"+dep+"/sales", strings.NewReader(body))
		r.Header.Set("X-Idempotency-Key", k)
		rc := chi.NewRouteContext()
		rc.URLParams.Add("infoID", dep)
		ctx := context.WithValue(platform.WithAdmin(r.Context(), a), chi.RouteCtxKey, rc)
		w := httptest.NewRecorder()
		platform.RequireIdempotency(s.Config.InternalKey)(h).ServeHTTP(w, r.WithContext(ctx))
		return w
	}
	sale := Order{ID: uuid.NewString(), DepartmentID: dep, BookingSource: "cashier", Status: "confirmed", StaffActorID: &actor.ID, Quote: Quote{BathID: 1}}
	original := request(actor, key, "{}", func(w http.ResponseWriter, r *http.Request) {
		tx, err := s.DB.Begin(r.Context())
		require.NoError(t, err)
		defer tx.Rollback(r.Context())
		op, err := platform.LoadOperation(r, tx, "walkin:"+actor.ID, s.Config.InternalKey)
		require.NoError(t, err)
		require.True(t, op.Commit(w, r, 201, sale))
	})
	repeated := request(actor, key, "{}", s.walkins)
	require.Equal(t, 201, repeated.Code)
	require.Equal(t, "true", repeated.Header().Get("Idempotency-Replayed"))
	require.JSONEq(t, original.Body.String(), repeated.Body.String())
	require.Equal(t, 503, request(actor, uuid.NewString(), "{}", s.walkins).Code)
	require.Equal(t, 409, request(actor, key, `{"version":2}`, s.walkins).Code)
	actor.BathIDs = []int32{2}
	require.Equal(t, 404, request(actor, key, "{}", s.walkins).Code)
}
