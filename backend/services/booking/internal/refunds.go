package booking

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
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
	return calculateRefund(o, indices, now, false)
}
func calculateRefund(o Order, indices []int, now time.Time, facility bool) (refundPreview, error) {
	v := refundPreview{Version: o.Version, Test: true, Method: o.TestTender}
	if o.BookingSource == "web" {
		v.Method = "web"
	}
	if (!facility && o.ClosureDue > 0) || o.Status != "confirmed" || (o.BookingSource != "web" && o.BookingSource != "cashier") || len(o.Quote.Resources) == 0 || (!facility && !now.Before(o.Selection.StartsAt)) {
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
	v.Base = o.received() - o.Refunded
	if len(o.Quote.Groups) > 0 {
		amount, err := familyRefund(o.Quote.Groups, indices)
		if err != nil {
			return v, err
		}
		if amount > v.Base || len(indices) == left && amount != v.Base {
			return v, platform.Conflict("group_review", "Сумма групп не соответствует оплате")
		}
		v.Base = amount
	} else if len(indices) != left {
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
	if o.Quote.Mode == "sauna" && !facility {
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
		Reason   string  `json:"reason" validate:"omitempty,oneof=customer_request duplicate staff_error other"`
		Comment  string  `json:"comment" validate:"max=500"`
		Version  int64   `json:"version" validate:"min=1"`
		Seats    []int   `json:"seat_indices" validate:"max=100,unique,dive,min=1,max=100"`
		Expected int64   `json:"expected_amount_kopecks" validate:"min=0"`
		Shift    *string `json:"shift_id" validate:"omitempty,uuid"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	if preview && (in.Reason != "" || in.Comment != "") {
		platform.Fail(w, platform.Bad("Причина указывается при оформлении возврата"))
		return
	}
	in.Comment = strings.TrimSpace(in.Comment)
	if !platform.SafeText(in.Comment, 0, 500, false) || ((in.Reason == "staff_error" || in.Reason == "other") && in.Comment == "") {
		platform.Fail(w, platform.Bad("Проверьте комментарий. Для ошибки сотрудника и другой причины необходимо пояснение"))
		return
	}
	if in.Reason == "" {
		in.Reason = "unspecified"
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
	if err = checkPendingClosure(ctx, tx, o.ID); err != nil {
		platform.Fail(w, err)
		return
	}
	v, err := refundFor(o, in.Seats, o.ServerTime)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	var used, recorded bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM ticket_visits WHERE order_id=$1 AND (seat_index=0 OR seat_index=ANY($2::int[]))),
 (SELECT `+ledgerMatches+` FROM orders o WHERE o.id=$1)`, o.ID, v.Seats).Scan(&used, &recorded)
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
		_, err = recordRefund(ctx, tx, o, v, in.Shift, in.Reason, in.Comment, false)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	s.finishStaffBooking(w, r, op, o.ID, 200)
}

// A group scan consumes the whole order. After individual scans, use the
// same partial-refund rules as the preview, including the family restriction.
func canRefundUnused(o Order, visited []int) bool {
	if slices.Contains(visited, 0) {
		return false
	}
	var seats []int
	for _, group := range o.Quote.Groups {
		if !slices.Contains(o.Returned, group.Guardian) && !slices.Contains(visited, group.Guardian) {
			seats = append(seats, group.Seats...)
		}
	}
	if len(o.Quote.Groups) == 0 {
		for i := range o.Quote.Resources {
			if !slices.Contains(o.Returned, i+1) && !slices.Contains(visited, i+1) {
				seats = append(seats, i+1)
			}
		}
	}
	if len(seats) == 0 {
		return false
	}
	_, err := refundFor(o, seats, o.ServerTime)
	return err == nil
}

func recordRefund(ctx context.Context, tx pgx.Tx, o Order, v refundPreview, shift *string, reason, comment string, facility bool) (string, error) {
	a := platform.CurrentAdmin(ctx)
	refundID := uuid.NewString()
	_, err := tx.Exec(ctx, `INSERT INTO test_refunds(id,order_id,actor_id,shift_id,method,seat_indices,amount_kopecks,withheld_kopecks,reason,comment) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, refundID, o.ID, a.ID, shift, v.Method, v.Seats, v.Amount, v.Withheld, reason, comment)
	if err == nil {
		tag, updateErr := tx.Exec(ctx, `UPDATE orders SET returned_seats=CASE WHEN $5 THEN returned_seats ELSE returned_seats||$2::int[] END,refunded_kopecks=refunded_kopecks+$3,version=version+1,
 cancellation_reviewed_at=CASE WHEN cancellation_requested_at IS NOT NULL THEN coalesce(cancellation_reviewed_at,clock_timestamp()) END
 WHERE id=$1 AND ($4 OR starts_at>clock_timestamp())`, o.ID, v.Seats, v.Amount, facility, facility && shift != nil)
		err = updateErr
		if err == nil && tag.RowsAffected() != 1 {
			err = platform.Conflict("refund_unavailable", "Сеанс уже начался")
		}
	}
	if err == nil && v.Method == "web" && v.Amount > 0 {
		total := o.Refunded + v.Amount
		err = emitRefunds(ctx, tx, o.ID, total)
		if err == nil {
			_, err = tx.Exec(ctx, `INSERT INTO refund_checks(order_id,expected) VALUES($1,$2)
 ON CONFLICT(order_id) DO UPDATE SET expected=excluded.expected, next_check=excluded.next_check,
 checks=0,last_state=NULL`, o.ID, total)
		}
	}
	if err == nil {
		err = operationalEvent(ctx, tx, "order.test_refund", o.ID, struct {
			refundPreview
			ID     string `json:"refund_id"`
			Reason string `json:"reason"`
		}{v, refundID, reason})
	}

	return refundID, err
}
