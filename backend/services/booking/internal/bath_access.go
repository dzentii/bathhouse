package booking

import (
	"context"
	"errors"
	"net/http"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const orderBathQuery = "SELECT d.bath_id FROM orders o JOIN departments d ON d.id=o.department_id WHERE o.id=$1"

func lookupBath(ctx context.Context, db queryer, query, id, notFound string) (int32, error) {
	var bath int32
	err := db.QueryRow(ctx, query, id).Scan(&bath)
	if errors.Is(err, pgx.ErrNoRows) {
		err = platform.Err(404, "not_found", notFound)
	}
	return bath, err
}

func (s *Service) authorizeBathRoute(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		if n := chi.URLParam(r, "orderID"); orderNumber.MatchString(n) {
			id, err := s.resolveOrder(ctx, n)
			if err != nil {
				platform.Fail(w, err)
				return
			}
			params := chi.RouteContext(ctx).URLParams
			for i, k := range params.Keys {
				if k == "orderID" {
					params.Values[i] = id
				}
			}
		}
		actor := platform.CurrentAdmin(ctx)
		if actor.RestrictedBaths() {
			var err error
			switch {
			case chi.URLParam(r, "departmentID") != "":
				err = checkDepartmentBath(ctx, s.DB, chi.URLParam(r, "departmentID"))
			case chi.URLParam(r, "orderID") != "":
				err = s.checkBathByUUID(ctx, orderBathQuery, chi.URLParam(r, "orderID"), "Заказ не найден")
			case chi.URLParam(r, "blockID") != "":
				err = s.checkBathByUUID(ctx, "SELECT d.bath_id FROM resource_blocks b JOIN departments d ON d.id=b.department_id WHERE b.id=$1", chi.URLParam(r, "blockID"), "Блокировка не найдена")
			}
			if err != nil {
				platform.Fail(w, err)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Service) checkBathByUUID(ctx context.Context, query, id, notFound string) error {
	parsed, err := uuid.Parse(id)
	if err != nil {
		return platform.Err(404, "not_found", notFound)
	}
	bath, err := lookupBath(ctx, s.DB, query, parsed.String(), notFound)
	if err == nil && !platform.CurrentAdmin(ctx).CanAccessBath(bath) {
		return platform.Err(404, "not_found", notFound)
	}
	return err
}

// For department IDs from a request body or query string, authorize before a
// mutation can replay a response issued under a previous scope.
func checkDepartmentBath(ctx context.Context, db queryer, id string) error {
	actor := platform.CurrentAdmin(ctx)
	if !actor.RestrictedBaths() {
		return nil
	}
	const notFound = "Отделение не найдено"
	bath, err := lookupBath(ctx, db, "SELECT bath_id FROM departments WHERE id=$1", id, notFound)
	if err == nil && !actor.CanAccessBath(bath) {
		return platform.Err(404, "not_found", notFound)
	}
	return err
}

func (s *Service) orderBath(w http.ResponseWriter, r *http.Request) {
	id, err := uuid.Parse(chi.URLParam(r, "orderID"))
	if err != nil {
		platform.Fail(w, platform.Err(404, "not_found", "Заказ не найден"))
		return
	}
	bath, err := lookupBath(r.Context(), s.DB, orderBathQuery, id.String(), "Заказ не найден")
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, http.StatusOK, map[string]int32{"bath_id": bath})
}
