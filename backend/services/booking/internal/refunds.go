package booking

import (
	"net/http"
	"slices"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

type refundPreview struct {
	Version  int64  `json:"version"`
	Seats    []int  `json:"seat_indices"`
	Base     int64  `json:"base_kopecks"`
	Withheld int64  `json:"withheld_kopecks"`
	Amount   int64  `json:"refund_kopecks"`
	Method   string `json:"method"`
	Test     bool   `json:"test_mode"`
}

func refundFor(o Order, indices []int, now time.Time) (refundPreview, error) {
	v := refundPreview{Version: o.Version, Test: true, Method: o.TestTender}
	if o.BookingSource == "web" {
		v.Method = "web"
	}
	if o.Status != "confirmed" || (o.BookingSource != "web" && o.BookingSource != "cashier") || len(o.Quote.Resources) == 0 || !now.Before(o.Selection.StartsAt) {
		return v, platform.Conflict("refund_unavailable", "Возврат доступен только для оплаченного заказа до начала посещения")
	}
	left := len(o.Quote.Resources) - len(o.Returned)
	if len(indices) == 0 {
		for i := range o.Quote.Resources {
			if !slices.Contains(o.Returned, i+1) {
				indices = append(indices, i+1)
			}
		}
	}
	if left <= 0 {
		return v, platform.Conflict("already_returned", "Все места уже возвращены")
	}
	for _, i := range indices {
		if i < 1 || i > len(o.Quote.Resources) || slices.Contains(o.Returned, i) {
			return v, platform.Conflict("invalid_refund_seat", "Проверьте возвращаемые места")
		}
	}
	v.Seats = indices
	v.Base = o.Amount - o.Refunded
	if len(indices) != left {
		if o.Quote.Mode != "session" {
			return v, platform.Conflict("refund_unavailable", "Сауна возвращается целиком")
		}
		for _, g := range o.Quote.Guests {
			if g.Age < 18 {
				return v, platform.Conflict("group_review", "В заказе есть дети. Для частичного возврата нужна проверка сопровождающего")
			}
		}
		if o.Amount%int64(len(o.Quote.Resources)) != 0 {
			return v, platform.Conflict("group_review", "Проверьте цену каждого места")
		}
		v.Base = o.Amount / int64(len(o.Quote.Resources)) * int64(len(indices))
	}
	if o.Quote.Mode == "sauna" {
		at := now
		if o.CancellationRequested != nil && o.CancellationReviewed == nil {
			at = *o.CancellationRequested
		}
		lead := o.Selection.StartsAt.Sub(at)
		var percent int64
		if lead < 4*time.Hour {
			percent = 25
		} else if lead < 12*time.Hour {
			percent = 10
		}
		v.Withheld = (v.Base*percent + 50) / 100
	}
	v.Amount = v.Base - v.Withheld
	return v, nil
}

func (s *Service) previewRefund(w http.ResponseWriter, r *http.Request) {
	s.processRefund(w, r, true)
}
func (s *Service) refund(w http.ResponseWriter, r *http.Request) {
	s.processRefund(w, r, false)
}
func (s *Service) processRefund(w http.ResponseWriter, r *http.Request, preview bool) {
	var in struct {
		Version  int64   `json:"version" validate:"min=1"`
		Seats    []int   `json:"seat_indices" validate:"max=100,unique,dive,min=1,max=100"`
		Expected int64   `json:"expected_amount_kopecks" validate:"min=0"`
		Shift    *string `json:"shift_id" validate:"omitempty,uuid"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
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
	op, err := platform.LoadOperation(r, tx, "refund:"+a.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	if o.Version != in.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Обновите заказ"))
		return
	}
	v, err := refundFor(o, in.Seats, o.ServerTime)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	var used, recorded bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM ticket_visits WHERE order_id=$1 AND (seat_index=0 OR seat_index=ANY($2::int[]))),
 (SELECT count(*) FROM payment_decisions WHERE order_id=$1 AND status='accepted')=1`, o.ID, v.Seats).Scan(&used, &recorded)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if used || (v.Method == "web" && !recorded) {
		platform.Fail(w, platform.Conflict("refund_unavailable", "Проверьте проходы и оплату"))
		return
	}
	if preview {
		platform.JSON(w, 200, v)
		return
	}
	if v.Amount != in.Expected || (v.Method == "web") != (in.Shift == nil) {
		platform.Fail(w, platform.Conflict("refund_changed", "Обновите расчёт возврата и проверьте смену"))
		return
	}
	if in.Shift != nil {
		if err = registerSale(ctx, tx, *in.Shift, d.BathID); err != nil {
			platform.Fail(w, err)
			return
		}
		if v.Method == "cash" {
			shift, err := readShift(ctx, tx, *in.Shift)
			if err != nil {
				platform.Fail(w, err)
				return
			}
			if shift.Expected < v.Amount {
				platform.Fail(w, platform.Conflict("insufficient_cash", "В смене недостаточно наличных"))
				return
			}
		}
	}
	resources := []string{}
	for _, i := range v.Seats {
		resources = append(resources, o.Quote.Resources[i-1].ID)
	}
	tag, err := tx.Exec(ctx, `UPDATE allocations SET active=false WHERE order_id=$1 AND active AND resource_id=ANY($2::text[])`, o.ID, resources)
	if err == nil && tag.RowsAffected() != int64(len(resources)) {
		err = platform.Conflict("allocation_mismatch", "Проверьте занятость мест")
	}
	if err == nil {
		_, err = tx.Exec(ctx, `INSERT INTO test_refunds(id,order_id,actor_id,shift_id,method,seat_indices,amount_kopecks,withheld_kopecks) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, uuid.NewString(), o.ID, a.ID, in.Shift, v.Method, v.Seats, v.Amount, v.Withheld)
	}
	if err == nil {
		tag, err = tx.Exec(ctx, `UPDATE orders SET returned_seats=returned_seats||$2::int[],refunded_kopecks=refunded_kopecks+$3,version=version+1,
 cancellation_reviewed_at=CASE WHEN cancellation_requested_at IS NOT NULL THEN coalesce(cancellation_reviewed_at,clock_timestamp()) END
 WHERE id=$1 AND starts_at>clock_timestamp()`, o.ID, v.Seats, v.Amount)
		if err == nil && tag.RowsAffected() != 1 {
			err = platform.Conflict("refund_unavailable", "Сеанс уже начался")
		}
	}
	if err == nil {
		err = operationalEvent(ctx, tx, "order.test_refund", o.ID, v)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	s.finishStaffBooking(w, r, op, o.ID, 200)
}
