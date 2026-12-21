package booking

import (
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

const blockOccupiedSQL = `SELECT EXISTS(SELECT FROM allocations WHERE active AND resource_id=ANY($1) AND span && tstzrange($2,$3,'[)'))
 OR EXISTS(SELECT FROM cashier_picks WHERE department_id=$4 AND resource_ids && $1::text[]
 AND starts_at<$3 AND busy_until>$2 AND expires_at>statement_timestamp())`

func validBlockPeriod(start, end time.Time) bool {
	return end.After(start) && end.Sub(start) <= 366*24*time.Hour && start.Equal(start.Truncate(time.Microsecond)) && end.Equal(end.Truncate(time.Microsecond))
}

func (s *Service) previewBlocks(w http.ResponseWriter, r *http.Request) {
	var in struct {
		DepartmentID string    `json:"department_id" validate:"required,max=80"`
		ResourceIDs  []string  `json:"resource_ids" validate:"required,min=1,max=500,unique,dive,required,max=100"`
		Start        time.Time `json:"starts_at" validate:"required"`
		End          time.Time `json:"ends_at" validate:"required"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	if !validBlockPeriod(in.Start, in.End) {
		platform.Fail(w, platform.Bad("Укажите положительный интервал до 366 дней с точностью до микросекунд"))
		return
	}
	limit, offset, err := platform.Page(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	tx, err := s.DB.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err = checkDepartmentBath(ctx, tx, in.DepartmentID); err != nil {
		platform.Fail(w, err)
		return
	}
	d, err := department(ctx, tx, in.DepartmentID, false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if _, err = selectedResources(ctx, tx, d, Selection{ResourceIDs: in.ResourceIDs}); err != nil {
		platform.Fail(w, err)
		return
	}
	// Match allocation spans, including the sauna cleaning buffer. Return one row
	// per order or block regardless of how many selected seats it affects.
	var conflicts []blockConflict
	var total int
	err = tx.QueryRow(ctx, `WITH conflicts AS (
 SELECT o.id::text AS id,o.status AS kind,min(lower(a.span)) AS starts_at,max(upper(a.span)) AS ends_at,
 array_agg(a.resource_id ORDER BY a.resource_id) AS resource_ids
 FROM orders o JOIN allocations a ON a.order_id=o.id
 WHERE o.department_id=$1 AND a.active AND a.resource_id=ANY($2::text[]) AND a.span && tstzrange($3,$4,'[)')
 AND (o.status='confirmed' OR o.status='held' AND o.expires_at>statement_timestamp()) GROUP BY o.id
 UNION ALL
 SELECT p.id::text,'held',p.starts_at,p.busy_until,ARRAY(SELECT x FROM unnest(p.resource_ids) x WHERE x=ANY($2) ORDER BY x)
 FROM cashier_picks p WHERE p.department_id=$1 AND p.resource_ids && $2::text[] AND p.starts_at<$4 AND p.busy_until>$3 AND p.expires_at>statement_timestamp()
 UNION ALL
 SELECT b.id::text,'blocked',b.starts_at,b.ends_at,ARRAY(SELECT x FROM unnest(b.resource_ids) x WHERE x=ANY($2) ORDER BY x)
 FROM resource_blocks b WHERE b.department_id=$1 AND b.active AND b.resource_ids && $2::text[] AND b.starts_at<$4 AND b.ends_at>$3
 )
 SELECT count(*), COALESCE((SELECT jsonb_agg(page ORDER BY starts_at,id) FROM
 (SELECT * FROM conflicts ORDER BY starts_at,id LIMIT $5 OFFSET $6) page),'[]'::jsonb) FROM conflicts`,
		d.ID, in.ResourceIDs, in.Start, in.End, limit, offset).Scan(&total, &conflicts)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"can_block": total == 0, "scheme_version": d.SchemeVersion, "total": total, "items": conflicts, "limit": limit, "offset": offset})
}

type blockConflict struct {
	ID    string    `json:"id"`
	Kind  string    `json:"kind"`
	Start time.Time `json:"starts_at"`
	End   time.Time `json:"ends_at"`
	IDs   []string  `json:"resource_ids"`
}
