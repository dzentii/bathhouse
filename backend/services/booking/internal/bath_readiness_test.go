package booking

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"banya.local/backend/internal/platform"
	"github.com/stretchr/testify/require"
)

func TestSaleNeedsCatalogConfirmation(t *testing.T) {
	d := Department{ID: "test", BathID: 1, Mode: "session"}
	for _, tc := range []struct {
		name, code string
		status     int
		data       string
	}{
		{"unavailable", "catalog_unavailable", 503, ""},
		{"incomplete", "catalog_unavailable", 200, `{"bath_id":1,"version":1,"active":true}`},
		{"other bath", "catalog_unavailable", 200, `{"bath_id":2,"version":1,"active":true,"items":[]}`},
		{"missing", "sales_closed", 200, `{"bath_id":1,"version":1,"active":true,"items":[]}`},
		{"pending", "sync_pending", 200, `{"bath_id":1,"version":1,"active":true,"items":[{"department_id":"test","mode":"session","active":true,"sync_status":"pending"}]}`},
		{"ready", "", 200, `{"bath_id":1,"version":1,"active":true,"items":[{"department_id":"test","mode":"session","active":true,"sync_status":"ready"}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.RequestURI() != "/internal/baths/1/sales?department_id=test" {
					http.NotFound(w, r)
					return
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.data))
			}))
			defer server.Close()
			s := Service{Config: platform.Config{CatalogURL: server.URL}}
			err := s.ensureCatalogSale(context.Background(), d)
			if tc.code == "" {
				require.NoError(t, err)
				return
			}
			var api *platform.APIError
			require.ErrorAs(t, err, &api)
			require.Equal(t, tc.code, api.Code)
		})
	}
}
