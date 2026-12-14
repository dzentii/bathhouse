package booking

import (
	"net/http"
	"strings"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Snapshot by bath. Use the same issue predicates as the drill-down so the
// operator can follow a count to the corresponding orders.
func (s *Service) operations(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	f, e := parseReportFilters(r.URL.Query())
	if e != nil {
		platform.Fail(w, e)
		return
	}
	var counts []string
	for _, issue := range []string{"expired_hold", "allocation_mismatch", "payment_mismatch", "cancellation_requested"} {
		predicate, _, err := searchFilter(orderSearch{Issue: issue})
		if err != nil {
			platform.Fail(w, err)
			return
		}
		counts = append(counts, "count(*) FILTER ("+predicate+") AS "+issue)
	}
	// Each input above is a fixed server-side expression, never request text.
	rows, e := s.DB.Query(ctx, `WITH scope AS (SELECT id,bath_id,entry_lead_minutes FROM departments WHERE (NOT $1 OR bath_id=ANY($2::integer[])) AND ($3::int IS NULL OR bath_id=$3)),
 summary AS (SELECT d.bath_id,`+strings.Join(counts, ",")+`,
 coalesce(sum(v.active),0)::bigint inside,
 coalesce(sum(v.active) FILTER(WHERE o.ends_at<statement_timestamp()),0)::bigint overdue,
 count(*) FILTER(WHERE o.status='confirmed' AND o.starts_at<=statement_timestamp()+d.entry_lead_minutes*interval '1 minute' AND o.ends_at>statement_timestamp() AND o.ticket_hash IS NOT NULL AND NOT coalesce(v.whole,false) AND coalesce(v.used,0)+cardinality(o.returned_seats)<greatest(1,jsonb_array_length(o.quote->'resources'))) awaiting_entry
 FROM scope d JOIN orders o ON o.department_id=d.id LEFT JOIN (SELECT order_id,count(*) used,bool_or(seat_index=0) whole,count(*) FILTER(WHERE exited_at IS NULL) active FROM ticket_visits GROUP BY order_id) v ON v.order_id=o.id GROUP BY d.bath_id)
 SELECT b.bath_id,coalesce(expired_hold,0) AS expired_hold,coalesce(allocation_mismatch,0) AS allocation_mismatch,coalesce(payment_mismatch,0) AS payment_mismatch,coalesce(cancellation_requested,0) AS cancellation_requested,
 coalesce(inside,0) AS inside,coalesce(overdue,0) AS overdue,coalesce(awaiting_entry,0) AS awaiting_entry,
 (SELECT count(*) FROM cash_shifts s WHERE s.bath_id=b.bath_id AND closed_at IS NULL) AS open_shifts
 FROM (SELECT DISTINCT bath_id FROM scope) b LEFT JOIN summary USING(bath_id) ORDER BY b.bath_id`, a.RestrictedBaths(), a.BathIDs, f.bathID)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	items, e := pgx.CollectRows(rows, pgx.RowToMap)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "test_mode": true})
}

func (s *Service) recoverOrder(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Version int64  `json:"version" validate:"min=1"`
		Reason  string `json:"reason" validate:"required,max=300"`
	}
	if e := platform.Decode(w, r, &in); e != nil {
		platform.Fail(w, e)
		return
	}
	if !platform.SafeText(strings.TrimSpace(in.Reason), 1, 300, false) {
		platform.Fail(w, platform.Bad("Укажите причину"))
		return
	}
	ctx := r.Context()
	id := chi.URLParam(r, "orderID")
	o, e := getOrder(ctx, s.DB, id, false)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	op, e := platform.LoadOperation(r, tx, "recover:"+platform.CurrentAdmin(ctx).ID, s.Config.InternalKey)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if op.Replay(w, r) {
		return
	}
	if _, e = loadDepartment(ctx, tx, o.DepartmentID, true, true); e != nil {
		platform.Fail(w, e)
		return
	}
	// Never synthesize a payment decision, resurrect a hold or remove confirmed capacity.
	tag, e := tx.Exec(ctx, `UPDATE orders SET status='expired',version=version+1 WHERE id=$1 AND department_id=$2 AND version=$3 AND status='held' AND expires_at<=statement_timestamp()
 AND NOT EXISTS(SELECT FROM payment_decisions WHERE order_id=$1 AND status='accepted')`, id, o.DepartmentID, in.Version)
	if e == nil && tag.RowsAffected() != 1 {
		e = platform.Conflict("recovery_unavailable", "Обновите заказ. Вручную можно завершить только просроченное удержание без принятой оплаты")
	}
	if e == nil {
		_, e = tx.Exec(ctx, "UPDATE allocations SET active=false WHERE order_id=$1 AND active", id)
	}
	if e == nil {
		e = emitOrder(ctx, tx, "order.expired", o.ID, map[string]string{"order_id": o.ID})
	}
	if e == nil {
		e = operationalEvent(ctx, tx, "order.recovered", id, in)
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	op.Commit(w, r, 200, map[string]string{"order_id": o.ID, "status": "expired"})
}

// No refund or deposit policy has been agreed. Keep pricing, recorded payments
// and permission to move money separate, including for manual reservations.
func (s *Service) settlement(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := chi.URLParam(r, "orderID")
	if uuid.Validate(id) != nil {
		platform.Fail(w, platform.Bad("Некорректный номер заказа"))
		return
	}
	var refundable bool
	var accepted int
	var o Order
	e := s.DB.QueryRow(ctx, `SELECT version,amount_kopecks,status,booking_source,refunded_kopecks,
 starts_at>statement_timestamp() AND cardinality(returned_seats)<jsonb_array_length(quote->'resources') AND NOT EXISTS (SELECT FROM ticket_visits WHERE order_id=orders.id AND seat_index=0),
 (SELECT count(*) FROM payment_decisions WHERE order_id=orders.id AND status='accepted')
 FROM orders WHERE id=$1`, id).Scan(&o.Version, &o.Amount, &o.Status, &o.BookingSource, &o.Refunded, &refundable, &accepted)
	if e == pgx.ErrNoRows {
		e = platform.Err(404, "not_found", "Заказ не найден")
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	view := map[string]any{"order_id": id, "version": o.Version, "quoted_kopecks": o.Amount, "currency": "RUB", "test_mode": true, "refund_enabled": false, "deposit_enabled": false}
	switch {
	case o.BookingSource == "web" && ((o.Status == "confirmed" && accepted != 1) || (o.Status != "confirmed" && accepted != 0)):
		view["state"] = "review"
	case o.Status == "confirmed" && (o.BookingSource == "web" || o.BookingSource == "cashier"):
		view["state"] = "paid"
		view["refund_enabled"] = refundable
		view["refunded_kopecks"] = o.Refunded
		view["net_kopecks"] = o.Amount - o.Refunded
		view["recorded_kopecks"] = o.Amount
	case o.Status == "confirmed":
		view["state"] = "manual_unrecorded"
	default:
		view["state"] = "no_sale"
	}
	platform.JSON(w, 200, view)
}
