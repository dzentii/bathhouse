package booking

import (
	"net/http"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
)

func cashierOwns(a platform.Admin, o Order) bool {
	return o.BookingSource == "cashier" && o.StaffActorID != nil && *o.StaffActorID == a.ID
}

func (s *Service) cashHolds(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	limit, offset, err := platform.Page(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	rows, err := s.DB.Query(ctx, `SELECT `+orderColumns+` FROM orders WHERE booking_source='cashier' AND staff_actor_id=$1 AND status='held' AND expires_at>statement_timestamp()
 AND (NOT $2::boolean OR department_id IN(SELECT id FROM departments WHERE bath_id=ANY($3::integer[])))
 ORDER BY expires_at,id LIMIT $4 OFFSET $5`, a.ID, a.RestrictedBaths(), a.BathIDs, limit, offset)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer rows.Close()
	items := []Order{}
	for rows.Next() {
		o, e := scanOrder(rows)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		items = append(items, o)
	}
	if err = rows.Err(); err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "limit": limit, "offset": offset})
}
func (s *Service) cashHold(w http.ResponseWriter, r *http.Request) {
	o, err := getOrder(r.Context(), s.DB, chi.URLParam(r, "orderID"), false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if !cashierOwns(platform.CurrentAdmin(r.Context()), o) {
		platform.Fail(w, platform.Err(404, "not_found", "Оформление не найдено"))
		return
	}
	if o.Status == "held" && o.ExpiresAt != nil && !o.ServerTime.Before(*o.ExpiresAt) {
		o.Status = "expired"
	}
	s.decorate(&o)
	platform.JSON(w, 200, o)
}

func (s *Service) confirmCash(w http.ResponseWriter, r *http.Request) { s.finishCash(w, r, true) }
func (s *Service) releaseCash(w http.ResponseWriter, r *http.Request) { s.finishCash(w, r, false) }
func (s *Service) finishCash(w http.ResponseWriter, r *http.Request, confirm bool) {
	var in struct {
		Shift   string `json:"shift_id,omitempty"`
		Version int64  `json:"version" validate:"min=1"`
		Tender  string `json:"test_tender" validate:"omitempty,oneof=cash card"`
		Amount  int64  `json:"expected_amount_kopecks" validate:"min=0"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	if !confirm && in.Shift != "" || confirm != (in.Tender != "") || confirm != (in.Amount > 0) {
		platform.Fail(w, platform.Bad("Тестовый способ расчёта и сумма нужны только для подтверждения"))
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	tx, d, o, err := s.lockedOrder(ctx, chi.URLParam(r, "orderID"), "", true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if !cashierOwns(a, o) {
		platform.Fail(w, platform.Err(404, "not_found", "Оформление не найдено"))
		return
	}
	op, err := platform.LoadOperation(r, tx, "cashier:finish:"+a.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	if o.Status != "held" {
		platform.Fail(w, platform.Conflict("order_inactive", "Удержание завершено"))
		return
	}
	if o.Version != in.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Обновите оформление"))
		return
	}
	action := "order.cashier_released"
	details := map[string]any{"test_mode": true}
	if confirm {
		if o.Amount != in.Amount {
			platform.Fail(w, platform.Conflict("price_changed", "Проверьте сумму удержания"))
			return
		}
		action = "order.cashier_confirmed"
		details["test_tender"] = in.Tender
		details["shift_id"] = in.Shift
		details["amount_kopecks"] = o.Amount
		if err = registerSale(ctx, tx, in.Shift, d.BathID); err != nil {
			platform.Fail(w, err)
			return
		}
		ticket := capability(o.ID, s.Config.TicketKey, "ticket")
		tag, e := tx.Exec(ctx, `UPDATE orders SET status='confirmed',version=version+1,confirmed_at=clock_timestamp(),test_tender=$2,ticket_hash=$3,shift_id=$4,
 ticket_expires_at=ends_at+interval '30 days',access_expires_at=ends_at+interval '30 days',contact_purge_at=ends_at+interval '30 days'
 WHERE id=$1 AND status='held' AND expires_at>clock_timestamp()`, o.ID, in.Tender, platform.Hash(ticket), in.Shift)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		if tag.RowsAffected() != 1 {
			platform.Fail(w, platform.Conflict("order_inactive", "Время удержания истекло"))
			return
		}
	} else {
		_, err = tx.Exec(ctx, "UPDATE orders SET status='released',version=version+1 WHERE id=$1", o.ID)
		if err == nil {
			_, err = tx.Exec(ctx, "UPDATE allocations SET active=false WHERE order_id=$1 AND active", o.ID)
		}
		if err != nil {
			platform.Fail(w, err)
			return
		}
	}
	if err = recordStaffBooking(ctx, tx, o.ID, a, action, o.BookingSource, details); err != nil {
		platform.Fail(w, err)
		return
	}
	s.finishStaffBooking(w, r, op, o.ID, 200)
}
