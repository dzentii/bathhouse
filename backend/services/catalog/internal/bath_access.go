package catalog

import (
	"net/http"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
)

func (s *Service) authorizeBath(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		actor := platform.CurrentAdmin(r.Context())
		if !actor.RestrictedBaths() {
			next.ServeHTTP(w, r)
			return
		}
		if chi.URLParam(r, "bathID") != "" {
			id, err := bathID(r)
			if err != nil {
				platform.Fail(w, err)
				return
			}
			if !actor.CanAccessBath(int32(id)) {
				platform.Fail(w, platform.Err(404, "not_found", "Баня не найдена"))
				return
			}
		}
		if department := chi.URLParam(r, "departmentID"); department != "" {
			var allowed bool
			err := s.DB.QueryRow(r.Context(), "SELECT EXISTS(SELECT 1 FROM departments WHERE id=$1 AND bath_id=ANY($2::integer[]))", department, actor.BathIDs).Scan(&allowed)
			if err != nil {
				platform.Fail(w, err)
				return
			}
			if !allowed {
				platform.Fail(w, platform.Err(404, "not_found", "Отделение не найдено"))
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Service) validateBathAssignments(w http.ResponseWriter, r *http.Request) {
	var in struct {
		BathIDs []int32 `json:"bath_ids" validate:"required,min=1,max=100,dive,gt=0"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	var count int
	if err := s.DB.QueryRow(r.Context(), "SELECT count(*) FROM baths WHERE id=ANY($1::integer[])", in.BathIDs).Scan(&count); err != nil {
		platform.Fail(w, err)
		return
	}
	if count != len(in.BathIDs) {
		platform.Fail(w, platform.Err(404, "not_found", "Баня не найдена"))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
