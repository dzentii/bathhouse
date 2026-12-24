package booking

import (
	"context"
	"net/http"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

type testVisit struct {
	Revision   string     `json:"visit_revision"`
	SeatIndex  int        `json:"seat_index"`
	ResourceID string     `json:"resource_id"`
	Number     string     `json:"order_number,omitempty"`
	OrderID    string     `json:"order_id"`
	Department string     `json:"department_id"`
	Bath       int32      `json:"bath_id"`
	Count      int        `json:"guests"`
	Entered    time.Time  `json:"entered_at"`
	Exited     *time.Time `json:"exited_at"`
	End        time.Time  `json:"scheduled_end"`
	Overdue    int64      `json:"overtime_seconds"`
	Fee        int64      `json:"overtime_kopecks"`
	Paid       bool       `json:"overtime_paid"`
	Test       bool       `json:"test_mode"`
}

const visitGuestCount = `CASE WHEN v.seat_index=0 THEN ` + allGuestsSQL + `
 WHEN o.quote ? 'admission_groups' THEN (o.quote->'admission_groups'->(v.seat_index-1)->>'guests')::int
 WHEN v.seat_index>1 THEN 1 ELSE ` + allGuestsSQL + `-jsonb_array_length(o.quote->'resources')+1 END`

const visitsSQL = `SELECT v.visit_revision::text,v.seat_index,case when v.seat_index=0 then '' else o.quote->'resources'->(v.seat_index-1)->>'id' end,o.order_number::text,o.id::text,d.id,d.bath_id,
 ` + visitGuestCount + `,
 v.entered_at,v.exited_at,o.ends_at,greatest(0,floor(extract(epoch FROM coalesce(v.exited_at,statement_timestamp())-o.ends_at)))::bigint,
 CASE WHEN EXISTS(SELECT FROM closure_items ci WHERE ci.order_id=o.id AND (v.seat_index=0 OR v.seat_index=ANY(ci.seats))) THEN 0 ELSE coalesce(ceil(greatest(0,extract(epoch FROM coalesce(v.exited_at,statement_timestamp())-o.ends_at)) /
 nullif((o.quote->>'overtime_minutes')::int*60,0))::bigint * (o.quote->>'overtime_kopecks')::bigint,0) END,
 EXISTS(SELECT FROM overtime_sales os WHERE os.order_id=v.order_id AND os.seat_index=v.seat_index),true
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
	if state != "" && state != "inside" && state != "exited" && state != "overdue" {
		platform.Fail(w, platform.Bad("Укажите inside, exited или overdue"))
		return
	}
	rows, e := s.DB.Query(ctx, visitsSQL+`WHERE (NOT $1 OR d.bath_id=ANY($2::int[])) AND ($3::int IS NULL OR d.bath_id=$3)
 AND ($4='' OR d.id=$4) AND ($5='' OR ($5='inside' AND v.exited_at IS NULL) OR ($5='exited' AND v.exited_at IS NOT NULL)
 OR ($5='overdue' AND v.exited_at IS NULL AND o.ends_at<=statement_timestamp()))
 ORDER BY CASE WHEN $5='overdue' THEN o.ends_at END,v.entered_at DESC,v.order_id,v.seat_index LIMIT $6 OFFSET $7`, a.RestrictedBaths(), a.BathIDs, f.bathID, f.departmentID, state, limit, offset)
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
		AgeChecked bool    `json:"age_checked,omitempty"`
		Index      int     `json:"seat_index" validate:"min=0,max=100"`
		Department *string `json:"department_id" validate:"omitempty,min=1,max=80"`
		Code       string  `json:"code" validate:"max=128"`
		Bath       int32   `json:"bath_id" validate:"min=1"`
		Action     string  `json:"action" validate:"required,oneof=enter exit"`
		Reason     string  `json:"reason" validate:"max=300"`
	}
	if e := platform.Decode(w, r, &in); e != nil {
		platform.Fail(w, e)
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	id := chi.URLParam(r, "orderID")
	missing := platform.Err(404, "not_found", "Билет не найден в выбранной бане")
	generation := 0
	if id == "" {
		ref, err := s.resolvePass(ctx, in.Code, &in.Bath, in.Department)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		if in.Index != 0 || in.Reason != "" {
			platform.Fail(w, missing)
			return
		}
		id = ref.id
		in.Index = ref.index
		generation = ref.generation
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
	var lead, ageChecks int
	e = tx.QueryRow(ctx, `SELECT d.entry_lead_minutes,coalesce((o.quote->>'age_checks')::int,0) FROM orders o JOIN departments d ON d.id=o.department_id
 WHERE o.id=$1 AND d.bath_id=$2 AND ($6::text IS NULL OR d.id=$6) AND o.status='confirmed' AND ($7 OR `+settledForEntry+`) AND o.ticket_hash IS NOT NULL AND ($3 OR o.ticket_hash=$4)
 AND ($7 OR NOT ($5=ANY(o.returned_seats) OR ($5=0 AND cardinality(o.returned_seats)>0))) AND ($5::int=0 OR (d.mode='session' AND $5<=jsonb_array_length(coalesce(o.quote->'admission_groups',o.quote->'resources')))) FOR UPDATE OF o`, id, in.Bath, in.Code == "", platform.Hash(s.ticketToken(id, generation)), in.Index, in.Department, in.Action == "exit").Scan(&lead, &ageChecks)
	if e == pgx.ErrNoRows {
		e = missing
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if in.Action == "enter" {
		if ageChecks > 0 && !in.AgeChecked {
			platform.Fail(w, platform.Conflict("age_check_required", "Подтвердите проверку возраста детей по документам"))
			return
		}
		tag, err := tx.Exec(ctx, `INSERT INTO ticket_visits(order_id,entered_by,seat_index) SELECT id,$2,$3 FROM orders
 WHERE id=$1 AND NOT EXISTS(SELECT FROM ticket_visits WHERE order_id=$1 AND (seat_index=0)<>($3::int=0))
 AND starts_at<=statement_timestamp()+$4::int*interval '1 minute' AND ends_at>statement_timestamp() AND ticket_expires_at>statement_timestamp()
 ON CONFLICT DO NOTHING`, id, a.ID, in.Index, lead)
		e = err
		if e == nil && tag.RowsAffected() == 0 {
			e = platform.Conflict("entry_unavailable", "Билет уже использован или сейчас вне времени визита")
		}
	} else {
		tag, err := tx.Exec(ctx, "UPDATE ticket_visits SET exited_at=clock_timestamp(),exited_by=$2,visit_revision=gen_random_uuid() WHERE order_id=$1 AND exited_at IS NULL AND seat_index=$3", id, a.ID, in.Index)
		e = err
		if e == nil && tag.RowsAffected() == 0 {
			e = platform.Conflict("no_active_visit", "Открытое посещение не найдено")
		}
	}
	if e == nil {
		details := map[string]any{"test_mode": true, "reason": in.Reason, "seat_index": in.Index}
		if in.Action == "enter" && ageChecks > 0 {
			details["age_checks"] = ageChecks
		}
		e = operationalEvent(ctx, tx, "visit."+in.Action, id, details)
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	rows, e := tx.Query(ctx, visitsSQL+"WHERE v.order_id=$1 AND v.seat_index=$2", id, in.Index)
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
