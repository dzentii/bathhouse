package booking

import (
	"net/http"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

// Notes form an append-only timeline. Corrections point to the preceding
// revision; the contact purge erases all revisions of the text.
func (s *Service) addNote(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Text     string `json:"text" validate:"required,max=1000"`
		Replaces int64  `json:"replaces,omitempty" validate:"min=0"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	in.Text = strings.TrimSpace(in.Text)
	if !platform.SafeText(in.Text, 1, 1000, true) {
		platform.Fail(w, platform.Bad("Некорректный комментарий"))
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	tx, _, o, err := s.lockedOrder(ctx, chi.URLParam(r, "orderID"), "", true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if o.ContactsPurgedAt != nil || !o.ServerTime.Before(o.AccessExpiresAt) {
		platform.Fail(w, platform.Conflict("order_archived", "Срок хранения комментариев завершён"))
		return
	}
	op, err := platform.LoadOperation(r, tx, "order-note:"+a.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	if in.Replaces != 0 {
		var ok bool
		err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM order_history h WHERE order_id=$1 AND id=$2 AND actor_id=$3 AND action='order.note'
 AND NOT EXISTS(SELECT 1 FROM order_history n WHERE n.order_id=$1 AND n.action='order.note' AND n.details->>'replaces'=h.id::text))`, o.ID, in.Replaces, a.ID).Scan(&ok)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		if !ok {
			platform.Fail(w, platform.Conflict("version_conflict", "Можно исправить только последнюю версию своего комментария"))
			return
		}
	}
	var id int64
	err = tx.QueryRow(ctx, `INSERT INTO order_history(order_id,actor_id,action,details,actor_name) VALUES($1,$2,'order.note',$3,$4) RETURNING id`, o.ID, a.ID, bytesJSON(in), a.DisplayName).Scan(&id)
	if err == nil {
		err = audit(ctx, tx, a, "order.note", o.ID, nil, map[string]int64{"note_id": id})
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.BindOrder(o.ID, o.AccessExpiresAt)
	op.Commit(w, r, 201, map[string]int64{"note_id": id})
}

func (s *Service) previewMove(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Version   int64     `json:"version" validate:"min=1"`
		Resources []string  `json:"resource_ids" validate:"required,min=1,max=100,dive,required,max=100"`
		Start     time.Time `json:"starts_at" validate:"required"`
		End       time.Time `json:"ends_at" validate:"required"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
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
	o, err := getOrder(ctx, tx, chi.URLParam(r, "orderID"), false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if o.Version != in.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Обновите заказ"))
		return
	}
	if !manualReady(o) && (o.Status != "confirmed" || !o.Selection.StartsAt.After(o.ServerTime)) {
		platform.Fail(w, platform.Conflict("order_inactive", "Нужна подтверждённая бронь до начала визита"))
		return
	}
	d, err := department(ctx, tx, o.DepartmentID, false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if !platform.CurrentAdmin(ctx).CanAccessBath(int32(d.BathID)) {
		platform.Fail(w, platform.Err(404, "not_found", "Заказ не найден"))
		return
	}
	sel := o.Selection
	sel.ResourceIDs, sel.StartsAt, sel.EndsAt = in.Resources, in.Start.UTC(), in.End.UTC()
	q, err := staffBookingQuote(ctx, tx, d, sel)
	if err == nil {
		err = applyBenefits(&q, o.Quote.Applied, &o.Quote)
	}
	if err == nil {
		err = requireAvailableExcept(ctx, tx, d, sel, o.ID)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	result := map[string]any{"version": o.Version, "current_amount_kopecks": o.Amount, "proposed_quote": q, "price_difference_kopecks": q.Amount - o.Amount}
	err = s.checkMove(ctx, tx, o, sel, q)
	result["manual_move_allowed"] = err == nil
	if err != nil {
		if issue, ok := err.(*platform.APIError); ok && issue.Status == 409 {
			result["unavailable_reason"] = issue.Message
		} else {
			platform.Fail(w, err)
			return
		}
	}
	platform.JSON(w, 200, result)
}

// Reviewing a request acknowledges it. It never releases capacity, invalidates
// a ticket or decides the amount of a refund.
func (s *Service) requestCancellation(w http.ResponseWriter, r *http.Request) {
	s.cancellation(w, r, false)
}
func (s *Service) reviewCancellation(w http.ResponseWriter, r *http.Request) {
	s.cancellation(w, r, true)
}
func (s *Service) cancellation(w http.ResponseWriter, r *http.Request, review bool) {
	var in struct {
		Version int64 `json:"version" validate:"min=1"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	tx, _, o, err := s.lockedOrder(ctx, chi.URLParam(r, "orderID"), platform.Bearer(r), review)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	actor := platform.CurrentAdmin(ctx)
	op, err := platform.LoadOperation(r, tx, "cancellation:"+o.ID+":"+actor.ID, s.Config.InternalKey)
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
	if o.Status != "confirmed" || len(o.Returned) >= len(o.Quote.Resources) || o.BookingSource != "web" || o.CancellationReviewed != nil || review != (o.CancellationRequested != nil) {
		platform.Fail(w, platform.Conflict("invalid_request_state", "Проверьте статус заказа и заявки"))
		return
	}
	action := "order.cancellation_requested"
	var by any
	if review {
		by = actor.ID
		action = "order.cancellation_reviewed"
		_, err = tx.Exec(ctx, "UPDATE orders SET cancellation_reviewed_at=clock_timestamp(),version=version+1 WHERE id=$1", o.ID)
		if err == nil {
			err = audit(ctx, tx, actor, action, o.ID, nil, nil)
		}
	} else {
		tag, e := tx.Exec(ctx, "UPDATE orders SET cancellation_requested_at=statement_timestamp(),version=version+1 WHERE id=$1 AND starts_at>statement_timestamp()", o.ID)
		err = e
		if err == nil && tag.RowsAffected() == 0 {
			err = platform.Conflict("order_inactive", "Визит уже начался")
		}
	}
	if err == nil {
		_, err = tx.Exec(ctx, "INSERT INTO order_history(order_id,actor_id,action,actor_name) VALUES($1,$2,$3,$4)", o.ID, by, action, actor.DisplayName)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	s.finishStaffBooking(w, r, op, o.ID, 200)
}
