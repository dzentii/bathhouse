package booking

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"banya.local/backend/internal/platform"
	"github.com/stretchr/testify/require"
)

func TestCabinetFailsClosed(t *testing.T) {
	for _, status := range []int{200, 401, 503} {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(status) }))
		s := Service{Config: platform.Config{IdentityURL: upstream.URL}}
		handler := s.optionalVisitor(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Fatal("unverified visitor reached order") }))
		for _, url := range []string{"/api/v1/orders/example", "/internal/orders/example/payment-context"} {
			req := httptest.NewRequest("GET", url, nil)
			token := "v1." + platform.RandomToken()
			if url[1] == 'i' {
				req.Header.Set("X-Order-Token", token)
			} else {
				req.Header.Set("Authorization", "Bearer "+token)
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			if status == 401 {
				if url[1] == 'i' {
					require.Equal(t, 404, w.Code)
				} else {
					require.Equal(t, 401, w.Code)
				}
			} else {
				require.Equal(t, 503, w.Code)
			}
		}
		upstream.Close()
	}
}
