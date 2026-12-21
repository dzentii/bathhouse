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
	removeListSecrets(items)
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

func (s *Service) confirmCash(w http.ResponseWriter, r *http.Request) {
	s.finishCash(w, r, true, false)
}
func (s *Service) releaseCash(w http.ResponseWriter, r *http.Request) {
	s.finishCash(w, r, false, false)
}
func (s *Service) checkoutManual(w http.ResponseWriter, r *http.Request) {
	s.finishCash(w, r, true, true)
}
func (s *Service) finishCash(w http.ResponseWriter, r *http.Request, confirm, manual bool) {
	var in struct {
		BenefitsChecked bool   `json:"benefits_checked,omitempty"`
		Shift           string `json:"shift_id,omitempty"`
		Version         int64  `json:"version" validate:"min=1"`
		Tender          string `json:"test_tender" validate:"omitempty,oneof=cash card"`
		Amount          int64  `json:"expected_amount_kopecks" validate:"min=0"`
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
	if !manual && !cashierOwns(a, o) {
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
	if manual && !manualReady(o) {
		platform.Fail(w, platform.Conflict("manual_required", "Выберите неоплаченную ручную бронь до начала визита"))
		return
	}
	if !manual && o.Status != "held" {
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
		if len(o.Quote.Applied) > 0 {
			if !in.BenefitsChecked {
				platform.Fail(w, platform.Bad("Проверьте документы для всех льготных мест"))
				return
			}
			details["benefits_checked"] = true
			details["benefit_seats"] = o.Quote.Applied
		}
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
		if manual {
			details["original_source"] = o.BookingSource
			details["original_staff_id"] = o.StaffActorID
			o.BookingSource = "cashier"
		}
		ticket := capability(o.ID, s.Config.TicketKey, "ticket")
		tag, e := tx.Exec(ctx, `UPDATE orders SET handoff_shift_id=NULL,expires_at=CASE WHEN $5 THEN NULL ELSE expires_at END,status='confirmed',booking_source='cashier',staff_actor_id=$6,version=version+1,confirmed_at=clock_timestamp(),test_tender=$2,ticket_hash=$3,shift_id=$4,
 ticket_expires_at=ends_at+interval '30 days',access_expires_at=ends_at+interval '30 days',contact_purge_at=ends_at+interval '30 days'
 WHERE id=$1 AND ((NOT $5::boolean AND status='held' AND expires_at>clock_timestamp())
 OR ($5 AND (status='confirmed' OR (status='held' AND expires_at>clock_timestamp())) AND booking_source IN ('phone','front_desk') AND starts_at>clock_timestamp()))`, o.ID, in.Tender, platform.Hash(ticket), in.Shift, manual, a.ID)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		if tag.RowsAffected() != 1 {
			platform.Fail(w, platform.Conflict("order_inactive", "Время удержания истекло"))
			return
		}
	} else {
		_, err = tx.Exec(ctx, "UPDATE orders SET handoff_shift_id=NULL,status='released',version=version+1 WHERE id=$1", o.ID)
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

func manualReady(o Order) bool {
	active := o.Status == "confirmed" || (o.Status == "held" && o.Quote.Mode == "sauna" && o.ExpiresAt != nil && o.ExpiresAt.After(o.ServerTime))
	return active && (o.BookingSource == "phone" || o.BookingSource == "front_desk") && o.Selection.StartsAt.After(o.ServerTime)
}

// Let a cashier price a known reservation without granting order search or buyer access.
func (s *Service) manualCheckoutInfo(w http.ResponseWriter, r *http.Request) {
	o, err := getOrder(r.Context(), s.DB, chi.URLParam(r, "orderID"), false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if !manualReady(o) {
		platform.Fail(w, platform.Err(404, "not_found", "Бронь для оплаты не найдена"))
		return
	}
	result := map[string]any{"version": o.Version, "quote": o.Quote}
	if o.Status == "held" {
		result["expires_at"] = o.ExpiresAt
	}
	platform.JSON(w, 200, result)
}
