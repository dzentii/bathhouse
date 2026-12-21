package booking

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

// Store the outgoing version while the department is locked, including
// changes made through the individual resource endpoints.
func archiveLayout(ctx context.Context, tx pgx.Tx, d Department, plan layout) error {
	_, err := tx.Exec(ctx, `INSERT INTO layout_versions(department_id,version,plan) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, d.ID, d.SchemeVersion, plan)
	return err
}
func archiveCurrentLayout(ctx context.Context, tx pgx.Tx, d Department) error {
	plan, _, err := loadLayout(ctx, tx, d, true)
	if err != nil {
		return err
	}
	return archiveLayout(ctx, tx, d, plan)
}
func savedLayout(ctx context.Context, db queryer, id string, version int64) (layout, error) {
	var plan layout
	err := db.QueryRow(ctx, "SELECT plan FROM layout_versions WHERE department_id=$1 AND version=$2", id, version).Scan(&plan)
	if err == pgx.ErrNoRows {
		err = platform.Err(404, "not_found", "Версия схемы не найдена")
	}
	return plan, err
}

func (s *Service) layoutVersions(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "departmentID")
	ctx := r.Context()
	if value := chi.URLParam(r, "layoutVersion"); value != "" {
		v, e := strconv.ParseInt(value, 10, 64)
		if e != nil || v < 1 {
			platform.Fail(w, platform.Bad("Некорректная версия схемы"))
			return
		}
		plan, e := savedLayout(ctx, s.DB, id, v)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		platform.JSON(w, 200, plan)
		return
	}
	limit, offset, err := platform.Page(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	rows, err := s.DB.Query(ctx, `SELECT version,saved_at,jsonb_array_length(plan->'resources') FROM layout_versions WHERE department_id=$1 ORDER BY version DESC LIMIT $2 OFFSET $3`, id, limit, offset)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	type item struct {
		Version int64     `json:"version"`
		Saved   time.Time `json:"saved_at"`
		Seats   int       `json:"seats"`
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[item])
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "limit": limit, "offset": offset})
}

// A template must never copy foreign resource IDs or silently retire seats.
// The draft can be inspected before the regular publication checks.
func templatePatch(current, source layout, foreign bool) layoutPatch {
	seats := map[string]seatPlacement{}
	for _, a := range current.Resources {
		seats[a.Label] = a
	}
	patch := layoutPatch{Elements: source.Elements}
	for _, a := range source.Resources {
		local := seats[a.Label]
		a.ID = local.ID
		if foreign {
			a.Comment = local.Comment
		}
		patch.Resources = append(patch.Resources, a)
	}
	return patch
}
