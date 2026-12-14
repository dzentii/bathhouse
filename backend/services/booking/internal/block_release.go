package booking

import (
	"context"
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// BlockRelease explicitly names both the resources and the half-open interval to free.
// Omitting a boundary must never silently expand an administrative operation.
type BlockRelease struct {
	Version     int64     `json:"version" validate:"required,min=1"`
	ResourceIDs []string  `json:"resource_ids" validate:"required,min=1,max=500,dive,required,max=100"`
	StartsAt    time.Time `json:"starts_at" validate:"required"`
	EndsAt      time.Time `json:"ends_at" validate:"required"`
}

type BlockReleaseResult struct {
	Original  Block        `json:"original"`
	Remaining []Block      `json:"remaining"`
	Released  BlockRelease `json:"released"`
}

// remainingBlocks subtracts a resource/time rectangle without widening the release.
// It produces at most three disjoint rectangles and does not modify the source.
func remainingBlocks(b Block, in BlockRelease) ([]Block, error) {
	if !in.StartsAt.Equal(in.StartsAt.Truncate(time.Microsecond)) || !in.EndsAt.Equal(in.EndsAt.Truncate(time.Microsecond)) {
		return nil, platform.Bad("Точность времени не должна превышать микросекунды")
	}
	if in.StartsAt.IsZero() || !in.EndsAt.After(in.StartsAt) || in.StartsAt.Before(b.StartsAt) || in.EndsAt.After(b.EndsAt) || len(in.ResourceIDs) == 0 || len(in.ResourceIDs) > 500 {
		return nil, platform.Bad("Период снятия должен находиться внутри блокировки")
	}
	selected := make(map[string]bool, len(in.ResourceIDs))
	for _, id := range in.ResourceIDs {
		if selected[id] {
			return nil, platform.Bad("Ресурс указан дважды")
		}
		selected[id] = true
	}
	untouched, affected := []string{}, []string{}
	for _, id := range b.ResourceIDs {
		if selected[id] {
			affected = append(affected, id)
		} else {
			untouched = append(untouched, id)
		}
	}
	if len(affected) != len(selected) {
		return nil, platform.Bad("Выбранные ресурсы не входят в блокировку")
	}
	remaining := make([]Block, 0, 3)
	add := func(ids []string, from, until time.Time) {
		if len(ids) == 0 || !until.After(from) {
			return
		}
		part := b
		part.ID, part.Version, part.Active = uuid.NewString(), 1, true
		part.ResourceIDs = append([]string(nil), ids...)
		part.StartsAt, part.EndsAt = from, until
		remaining = append(remaining, part)
	}
	add(untouched, b.StartsAt, b.EndsAt)
	add(affected, b.StartsAt, in.StartsAt)
	add(affected, in.EndsAt, b.EndsAt)
	return remaining, nil
}

func (s *Service) releaseBlock(w http.ResponseWriter, r *http.Request) {
	var in BlockRelease
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	parsedID, err := uuid.Parse(chi.URLParam(r, "blockID"))
	if err != nil {
		platform.Fail(w, platform.Bad("Некорректный blockID"))
		return
	}
	id := parsedID.String()
	var dep string
	if err := s.DB.QueryRow(r.Context(), "SELECT department_id FROM resource_blocks WHERE id=$1", id).Scan(&dep); err != nil {
		if err == pgx.ErrNoRows {
			err = platform.Err(404, "not_found", "Блокировка не найдена")
		}
		platform.Fail(w, err)
		return
	}
	tx, err := s.DB.Begin(r.Context())
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	op, err := platform.LoadOperation(r, tx, "admin:"+platform.CurrentAdmin(r.Context()).ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	// Same lock as holds and all other block changes: no concurrent allocation can
	// observe the old block disabled before its unaffected pieces have been saved.
	if _, err = department(r.Context(), tx, dep, true); err != nil {
		platform.Fail(w, err)
		return
	}
	var before Block
	if err = tx.QueryRow(r.Context(), "SELECT id::text,department_id,resource_ids,starts_at,ends_at,reason,version,active FROM resource_blocks WHERE id=$1 FOR UPDATE", id).Scan(&before.ID, &before.DepartmentID, &before.ResourceIDs, &before.StartsAt, &before.EndsAt, &before.Reason, &before.Version, &before.Active); err != nil {
		platform.Fail(w, err)
		return
	}
	if before.Version != in.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Блокировка уже изменена"))
		return
	}
	if !before.Active {
		platform.Fail(w, platform.Conflict("block_inactive", "Блокировка уже снята"))
		return
	}
	result, err := applyBlockRelease(r.Context(), tx, platform.CurrentAdmin(r.Context()), before, in)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 200, result)
}

func applyBlockRelease(ctx context.Context, tx pgx.Tx, actor platform.Admin, before Block, in BlockRelease) (BlockReleaseResult, error) {
	remaining, err := remainingBlocks(before, in)
	if err != nil {
		return BlockReleaseResult{}, err
	}
	original := before
	original.Active, original.Version = false, before.Version+1
	if _, err = tx.Exec(ctx, "UPDATE resource_blocks SET active=false,version=version+1 WHERE id=$1", before.ID); err != nil {
		return BlockReleaseResult{}, err
	}
	for _, b := range remaining {
		if _, err = tx.Exec(ctx, "INSERT INTO resource_blocks(id,department_id,resource_ids,starts_at,ends_at,reason) VALUES($1,$2,$3,$4,$5,$6)", b.ID, b.DepartmentID, b.ResourceIDs, b.StartsAt, b.EndsAt, b.Reason); err != nil {
			return BlockReleaseResult{}, err
		}
		if err = platform.Emit(ctx, tx, "resource.blocked", b.DepartmentID, map[string]string{"department_id": b.DepartmentID, "block_id": b.ID}); err != nil {
			return BlockReleaseResult{}, err
		}
	}
	result := BlockReleaseResult{Original: original, Remaining: remaining, Released: in}
	if err = audit(ctx, tx, actor, "resource.block.release", before.ID, before, result); err != nil {
		return BlockReleaseResult{}, err
	}
	if err = platform.Emit(ctx, tx, "resource.unblocked", before.DepartmentID, map[string]string{"department_id": before.DepartmentID, "block_id": before.ID}); err != nil {
		return BlockReleaseResult{}, err
	}
	return result, nil
}

// releaseBlockSelection subtracts one selection from every intersecting block in
// one transaction under the same department lock used by holds and block edits.
func (s *Service) releaseBlockSelection(w http.ResponseWriter, r *http.Request) {
	var in struct {
		DepartmentID string    `json:"department_id" validate:"required,max=80"`
		ResourceIDs  []string  `json:"resource_ids" validate:"required,min=1,max=500,dive,required,max=100"`
		StartsAt     time.Time `json:"starts_at" validate:"required"`
		EndsAt       time.Time `json:"ends_at" validate:"required"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	if !in.EndsAt.After(in.StartsAt) || in.EndsAt.Sub(in.StartsAt) > 31*24*time.Hour ||
		!in.StartsAt.Equal(in.StartsAt.Truncate(time.Microsecond)) || !in.EndsAt.Equal(in.EndsAt.Truncate(time.Microsecond)) {
		platform.Fail(w, platform.Bad("Нужен положительный период до 31 дня с точностью до микросекунд"))
		return
	}
	selected := make(map[string]bool, len(in.ResourceIDs))
	for _, id := range in.ResourceIDs {
		if selected[id] {
			platform.Fail(w, platform.Bad("Ресурс указан дважды"))
			return
		}
		selected[id] = true
	}

	ctx := r.Context()
	if err := checkDepartmentBath(ctx, s.DB, in.DepartmentID); err != nil {
		platform.Fail(w, err)
		return
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	actor := platform.CurrentAdmin(ctx)
	op, err := platform.LoadOperation(r, tx, "admin:"+actor.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	d, err := department(ctx, tx, in.DepartmentID, true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if _, err = selectedResources(ctx, tx, d, Selection{ResourceIDs: in.ResourceIDs}); err != nil {
		platform.Fail(w, err)
		return
	}

	const maxBlocks = 100
	rows, err := tx.Query(ctx, `SELECT id::text,department_id,resource_ids,starts_at,ends_at,reason,version,active
		FROM resource_blocks WHERE active AND department_id=$1 AND resource_ids && $2::text[]
		AND tstzrange(starts_at,ends_at,'[)') && tstzrange($3,$4,'[)')
		ORDER BY id LIMIT $5`, d.ID, in.ResourceIDs, in.StartsAt, in.EndsAt, maxBlocks+1)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	blocks, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Block, error) {
		var b Block
		err := row.Scan(&b.ID, &b.DepartmentID, &b.ResourceIDs, &b.StartsAt, &b.EndsAt, &b.Reason, &b.Version, &b.Active)
		return b, err
	})
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if len(blocks) > maxBlocks {
		platform.Fail(w, platform.Conflict("too_many_blocks", "Сократите период или количество выбранных ресурсов"))
		return
	}
	for _, b := range blocks {
		cut := BlockRelease{Version: b.Version, StartsAt: in.StartsAt, EndsAt: in.EndsAt}
		for _, id := range b.ResourceIDs {
			if selected[id] {
				cut.ResourceIDs = append(cut.ResourceIDs, id)
			}
		}
		if b.StartsAt.After(cut.StartsAt) {
			cut.StartsAt = b.StartsAt
		}
		if b.EndsAt.Before(cut.EndsAt) {
			cut.EndsAt = b.EndsAt
		}
		if _, err := applyBlockRelease(ctx, tx, actor, b, cut); err != nil {
			platform.Fail(w, err)
			return
		}
	}
	op.Commit(w, r, 200, map[string]int{"released_blocks": len(blocks)})
}
