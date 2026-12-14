package booking

import (
	"context"
	"net/http"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type testVisit struct {
	OrderID    string     `json:"order_id"`
	Department string     `json:"department_id"`
	Bath       int32      `json:"bath_id"`
	Count      int        `json:"guests"`
	Entered    time.Time  `json:"entered_at"`
	Exited     *time.Time `json:"exited_at"`
	End        time.Time  `json:"scheduled_end"`
	Overdue    int64      `json:"overtime_seconds"`
	Test       bool       `json:"test_mode"`
}

const visitsSQL = `SELECT o.id::text,d.id,d.bath_id,(SELECT sum((g->>'count')::int) FROM jsonb_array_elements(o.selection->'guests') g),
 v.entered_at,v.exited_at,o.ends_at,greatest(0,floor(extract(epoch FROM coalesce(v.exited_at,statement_timestamp())-o.ends_at)))::bigint,true
 FROM ticket_visits v JOIN orders o ON o.id=v.order_id JOIN departments d ON d.id=o.department_id `

func (s *Service) visits(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	f, e := parseReportFilters(r.URL.Query())
	if e != nil {
		platform.Fail(w, e)
		return
	}
	limit, offset, e := platform.Page(r)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	state := r.URL.Query().Get("status")
	if state != "" && state != "inside" && state != "exited" {
		platform.Fail(w, platform.Bad("Укажите inside или exited"))
		return
	}
	rows, e := s.DB.Query(ctx, visitsSQL+`WHERE (NOT $1 OR d.bath_id=ANY($2::int[])) AND ($3::int IS NULL OR d.bath_id=$3)
 AND ($4='' OR d.id=$4) AND ($5='' OR (v.exited_at IS NULL)=($5='inside'))
 ORDER BY v.entered_at DESC,v.order_id LIMIT $6 OFFSET $7`, a.RestrictedBaths(), a.BathIDs, f.bathID, f.departmentID, state, limit, offset)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	items, e := pgx.CollectRows(rows, pgx.RowToStructByPos[testVisit])
	if e != nil {
		platform.Fail(w, e)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "limit": limit, "offset": offset})
}
func operationalEvent(ctx context.Context, tx pgx.Tx, action, id string, data any) error {
	a := platform.CurrentAdmin(ctx)
	if _, e := tx.Exec(ctx, `INSERT INTO order_history(order_id,actor_id,actor_name,action,details) VALUES($1,$2,$3,$4,$5)`, id, a.ID, a.DisplayName, action, bytesJSON(data)); e != nil {
		return e
	}
	return audit(ctx, tx, a, action, id, nil, data)
}
func (s *Service) visit(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Code   string `json:"code" validate:"max=128"`
		Bath   int32  `json:"bath_id" validate:"min=1"`
		Action string `json:"action" validate:"required,oneof=enter exit"`
		Reason string `json:"reason" validate:"max=300"`
	}
	if e := platform.Decode(w, r, &in); e != nil {
		platform.Fail(w, e)
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	id := chi.URLParam(r, "orderID")
	missing := platform.Err(404, "not_found", "Билет не найден в выбранной бане")
	if id == "" {
		parts := strings.Split(in.Code, ".")
		if len(parts) != 3 || uuid.Validate(parts[1]) != nil || !platform.Equal(s.verificationCode(parts[1]), in.Code) || in.Reason != "" {
			platform.Fail(w, missing)
			return
		}
		id = parts[1]
	} else if in.Action != "exit" || in.Code != "" || !platform.SafeText(strings.TrimSpace(in.Reason), 1, 300, false) {
		platform.Fail(w, platform.Bad("Для ручного выхода укажите причину"))
		return
	}
	if !a.CanAccessBath(in.Bath) {
		platform.Fail(w, missing)
		return
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	op, e := platform.LoadOperation(r, tx, "visit:"+a.ID, s.Config.InternalKey)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if op.Replay(w, r) {
		return
	}
	var dep string
	e = tx.QueryRow(ctx, `SELECT d.id FROM orders o JOIN departments d ON d.id=o.department_id
 WHERE o.id=$1 AND d.bath_id=$2 AND o.status='confirmed' AND o.ticket_hash IS NOT NULL AND ($3 OR o.ticket_hash=$4)
 FOR UPDATE OF o`, id, in.Bath, in.Code == "", platform.Hash(capability(id, s.Config.TicketKey, "ticket"))).Scan(&dep)
	if e == pgx.ErrNoRows {
		e = missing
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if in.Action == "enter" {
		tag, err := tx.Exec(ctx, `INSERT INTO ticket_visits(order_id,entered_by) SELECT id,$2 FROM orders
 WHERE id=$1 AND starts_at<=statement_timestamp() AND ends_at>statement_timestamp() AND ticket_expires_at>statement_timestamp()
 ON CONFLICT DO NOTHING`, id, a.ID)
		e = err
		if e == nil && tag.RowsAffected() == 0 {
			e = platform.Conflict("entry_unavailable", "Билет уже использован или сейчас вне времени визита")
		}
	} else {
		tag, err := tx.Exec(ctx, "UPDATE ticket_visits SET exited_at=clock_timestamp(),exited_by=$2 WHERE order_id=$1 AND exited_at IS NULL", id, a.ID)
		e = err
		if e == nil && tag.RowsAffected() == 0 {
			e = platform.Conflict("no_active_visit", "Открытое посещение не найдено")
		}
	}
	if e == nil {
		e = operationalEvent(ctx, tx, "visit."+in.Action, id, map[string]any{"test_mode": true, "reason": in.Reason})
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	rows, e := tx.Query(ctx, visitsSQL+"WHERE v.order_id=$1", id)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	item, e := pgx.CollectOneRow(rows, pgx.RowToStructByPos[testVisit])
	if e != nil {
		platform.Fail(w, e)
		return
	}
	op.Commit(w, r, 200, item)
}
