package booking

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type correction struct {
	Bath       int32  `json:"bath_id" validate:"min=1"`
	Department string `json:"department_id" validate:"required,max=80"`
	Seat       *int   `json:"seat_index" validate:"required,min=0,max=100"`
	Revision   string `json:"visit_revision" validate:"required,uuid"`
	Action     string `json:"action" validate:"required,oneof=undo_enter undo_exit"`
	Reason     string `json:"reason" validate:"required,max=300"`
}

func (s *Service) correctVisit(w http.ResponseWriter, r *http.Request) {
	var in correction
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	in.Reason = strings.TrimSpace(in.Reason)
	id := chi.URLParam(r, "orderID")
	if uuid.Validate(id) != nil || !platform.SafeText(in.Reason, 1, 300, false) || !platform.SafeText(in.Department, 1, 80, false) {
		platform.Fail(w, platform.Bad("Проверьте заказ, отделение и причину исправления"))
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	missing := platform.Err(404, "not_found", "Посещение не найдено")
	if !a.CanAccessBath(in.Bath) {
		platform.Fail(w, missing)
		return
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	op, err := platform.LoadOperation(r, tx, "visit-correction:"+a.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}

	// Serialize with walk-in sales and policy changes before taking the order lock.
	if in.Action == "undo_exit" {
		if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", "catalog-projection:"+in.Department); err != nil {
			platform.Fail(w, err)
			return
		}
	}
	var before struct {
		Entered   time.Time  `json:"entered_at"`
		EnteredBy string     `json:"entered_by"`
		Exited    *time.Time `json:"exited_at,omitempty"`
		ExitedBy  *string    `json:"exited_by,omitempty"`
	}
	var revision, mode string
	var guests int
	err = tx.QueryRow(ctx, `SELECT v.entered_at,v.entered_by::text,v.exited_at,v.exited_by::text,v.visit_revision::text,o.quote->>'mode',`+visitGuestCount+`
 FROM orders o JOIN departments d ON d.id=o.department_id JOIN ticket_visits v ON v.order_id=o.id
 WHERE o.id=$1 AND d.id=$2 AND d.bath_id=$3 AND v.seat_index=$4 FOR UPDATE OF o,v`, id, in.Department, in.Bath, *in.Seat).
		Scan(&before.Entered, &before.EnteredBy, &before.Exited, &before.ExitedBy, &revision, &mode, &guests)
	if errors.Is(err, pgx.ErrNoRows) {
		err = missing
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	var cancelled bool
	if err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM closure_items WHERE order_id=$1 AND ($2::int=0 OR $2=ANY(seats)))", id, *in.Seat).Scan(&cancelled); err != nil {
		platform.Fail(w, err)
		return
	}
	if cancelled {
		platform.Fail(w, platform.Conflict("visit_cancelled", "Посещение отменено баней. Доступен выход"))
		return
	}
	if revision != in.Revision || (before.Exited == nil) != (in.Action == "undo_enter") {
		platform.Fail(w, platform.Conflict("visit_changed", "Отметка изменилась. Обновите журнал посещений"))
		return
	}
	state := "entry_cancelled"
	if in.Action == "undo_exit" {
		state = "inside"
		// Fresh snapshot after locking the visit: a concurrent cashier may have just committed.
		var paid bool
		err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM overtime_sales WHERE order_id=$1 AND seat_index=$2)", id, *in.Seat).Scan(&paid)
		if err == nil && paid {
			err = platform.Conflict("overtime_paid", "Выход с оплаченной доплатой исправить нельзя")
		}
		if err == nil && mode == "info" {
			var fits bool
			err = tx.QueryRow(ctx, `SELECT `+walkOccupiedSQL+`+$2<=coalesce((SELECT capacity FROM walkin_policy WHERE department_id=$1),0)`, in.Department, guests).Scan(&fits)
			if err == nil && !fits {
				err = platform.Conflict("walkin_capacity", "Недостаточно свободной вместимости для восстановления посещения")
			}
		}
		if err == nil {
			_, err = tx.Exec(ctx, "UPDATE ticket_visits SET exited_at=NULL,exited_by=NULL,visit_revision=gen_random_uuid() WHERE order_id=$1 AND seat_index=$2", id, *in.Seat)
		}
	} else {
		// After the scheduled end an entry cancellation would erase accrued overtime.
		tag, e := tx.Exec(ctx, `DELETE FROM ticket_visits v USING orders o WHERE o.id=v.order_id AND o.id=$1 AND v.seat_index=$2 AND o.ends_at>clock_timestamp()`, id, *in.Seat)
		err = e
		if err == nil && tag.RowsAffected() != 1 {
			err = platform.Conflict("visit_ended", "Время посещения истекло. Отменить вход нельзя")
		}
	}
	if err == nil {
		err = operationalEvent(ctx, tx, "visit."+in.Action, id, map[string]any{"correction": in, "before": before, "state": state, "test_mode": true})
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 200, map[string]any{"order_id": id, "seat_index": *in.Seat, "state": state, "test_mode": true})
}
