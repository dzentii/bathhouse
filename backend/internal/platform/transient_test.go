package platform

import (
	"fmt"
	"net/http/httptest"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/require"
)

func TestDatabaseFailureResponses(t *testing.T) {
	for code, status := range map[string]int{"57P01": 503, "55P03": 503, "40001": 503, "08006": 503, "42703": 500} {
		w := httptest.NewRecorder()
		Fail(w, fmt.Errorf("query: %w", &pgconn.PgError{Code: code, Message: "private detail"}))
		require.Equal(t, status, w.Code)
		require.NotContains(t, w.Body.String(), "private detail")
		if status == 503 {
			require.Equal(t, "2", w.Header().Get("Retry-After"))
		}
	}
}
