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
	for _, issue := range []string{"expired_hold", "allocation_mismatch", "payment_mismatch", "balance_due", "balance_overdue", "refund_overdue", "cancellation_requested"} {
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
 coalesce(sum(v.active),0)::bigint inside,coalesce(sum(v.people),0)::bigint inside_guests,
 coalesce(sum(v.active) FILTER(WHERE o.ends_at<statement_timestamp()),0)::bigint overdue,
 count(*) FILTER(WHERE o.status='confirmed' AND o.starts_at<=statement_timestamp()+d.entry_lead_minutes*interval '1 minute' AND o.ends_at>statement_timestamp() AND o.ticket_hash IS NOT NULL AND NOT coalesce(v.whole,false) AND coalesce(v.used,0)+cardinality(o.returned_seats)<greatest(1,jsonb_array_length(o.quote->'resources'))) awaiting_entry
 FROM scope d JOIN orders o ON o.department_id=d.id LEFT JOIN (
 SELECT v.order_id,sum(CASE WHEN v.seat_index=0 THEN 0 ELSE coalesce(jsonb_array_length(o.quote->'admission_groups'->(v.seat_index-1)->'seat_indices'),1) END) used,
 bool_or(v.seat_index=0) whole,count(*) FILTER(WHERE v.exited_at IS NULL) active,
 sum(`+visitGuestCount+`) FILTER(WHERE v.exited_at IS NULL) people
 FROM ticket_visits v JOIN orders o ON o.id=v.order_id JOIN scope sc ON sc.id=o.department_id GROUP BY v.order_id) v ON v.order_id=o.id GROUP BY d.bath_id)
 SELECT b.bath_id,coalesce(expired_hold,0) AS expired_hold,coalesce(allocation_mismatch,0) AS allocation_mismatch,coalesce(payment_mismatch,0) AS payment_mismatch,coalesce(balance_due,0) AS balance_due,coalesce(balance_overdue,0) AS balance_overdue,coalesce(refund_overdue,0) AS refund_overdue,coalesce(cancellation_requested,0) AS cancellation_requested,
 coalesce(inside,0) AS inside,coalesce(inside_guests,0) AS inside_guests,coalesce(overdue,0) AS overdue,coalesce(awaiting_entry,0) AS awaiting_entry,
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
		Action  string `json:"action" validate:"omitempty,oneof=expire_hold release_stale retry_refund_check"`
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
	actor := platform.CurrentAdmin(ctx)
	if e = checkDepartmentBath(ctx, tx, o.DepartmentID); e != nil {
		platform.Fail(w, e)
		return
	}
	if op.Replay(w, r) {
		return
	}
	// Read Payment before taking department locks. Check the version and
	// local evidence again under the lock before changing capacity.
	bankState := ""
	if o.BookingSource == "web" {
		results, err := s.compareOrders(ctx, tx, []string{o.ID}, false)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		bankState = results[o.ID].State
		if bankState == "unavailable" || bankState == "" {
			platform.Fail(w, platform.Err(503, "payment_unavailable", "Повторите сверку позже"))
			return
		}
	}
	d, err := loadDepartment(ctx, tx, o.DepartmentID, true, true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if !actor.CanAccessBath(int32(d.BathID)) {
		platform.Fail(w, platform.Err(404, "not_found", "Заказ не найден"))
		return
	}
	current, err := getOrder(ctx, tx, o.ID, true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if current.DepartmentID != o.DepartmentID || current.Version != in.Version || current.Version != o.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Повторите проверку заказа"))
		return
	}
	rows, err := tx.Query(ctx, inspectOrdersSQL, actor.RestrictedBaths(), actor.BathIDs, d.BathID, d.ID, "", o.ID, 1)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	probe, err := pgx.CollectOneRow(rows, readProbe)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if in.Action == "" {
		in.Action = "expire_hold"
	}
	if !probe.allows(in.Action, bankState) {
		platform.Fail(w, platform.Conflict("recovery_unavailable", "Нужно повторно проверить заказ и его оплаты"))
		return
	}
	switch in.Action {
	case "release_stale":
		tag, err := tx.Exec(ctx, "UPDATE allocations SET active=false WHERE order_id=$1 AND active AND resource_id=ANY($2::text[])", o.ID, probe.stale())
		e = err
		if e == nil && tag.RowsAffected() != int64(len(probe.stale())) {
			e = platform.Conflict("allocation_mismatch", "Состав занятых мест изменился")
		}
	case "retry_refund_check":
		_, e = tx.Exec(ctx, `INSERT INTO refund_checks(order_id,expected,next_check) VALUES($1,$2,clock_timestamp())
 ON CONFLICT(order_id) DO UPDATE SET expected=excluded.expected,next_check=excluded.next_check`, o.ID, probe.refund+probe.moveRefund)
	case "expire_hold":
		// Never synthesize a payment decision, resurrect a hold or remove confirmed capacity.
		tag, err := tx.Exec(ctx, `UPDATE orders SET status='expired',version=version+1 WHERE id=$1 AND department_id=$2 AND version=$3 AND status='held' AND expires_at<=statement_timestamp()
 AND NOT EXISTS(SELECT FROM payment_decisions WHERE order_id=$1 AND status='accepted')`, id, o.DepartmentID, in.Version)
		e = err
		if e == nil && tag.RowsAffected() != 1 {
			e = platform.Conflict("recovery_unavailable", "Обновите заказ. Вручную можно завершить только просроченное удержание без принятой оплаты")
		}
		if e == nil {
			_, e = tx.Exec(ctx, "UPDATE allocations SET active=false WHERE order_id=$1 AND active", id)
		}
		if e == nil {
			e = emitOrder(ctx, tx, "order.expired", o.ID, map[string]string{"order_id": o.ID})
		}
		current.Status = "expired"
	}
	if e == nil && in.Action != "expire_hold" {
		_, e = tx.Exec(ctx, "UPDATE orders SET version=version+1 WHERE id=$1", o.ID)
	}
	if e == nil {
		e = operationalEvent(ctx, tx, "order.recovered", id, in)
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if op.Commit(w, r, 200, map[string]string{"order_id": o.ID, "status": current.Status}) {
		s.invalidate(ctx, d.ID)
	}
}

// Settlement is advisory. Commit rechecks visits, order version and the shift under locks.
func (s *Service) settlement(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := chi.URLParam(r, "orderID")
	parsed, parseErr := uuid.Parse(id)
	if parseErr != nil {
		platform.Fail(w, platform.Bad("Некорректный номер заказа"))
		return
	}
	id = parsed.String()
	var matches bool
	var o Order
	var visited []int
	tx, e := s.DB.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead})
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer tx.Rollback(ctx)
	e = tx.QueryRow(ctx, `SELECT version,amount_kopecks,status,booking_source,refunded_kopecks,move_refund_kopecks,quote,returned_seats,starts_at,statement_timestamp(),
 ARRAY(SELECT seat_index FROM ticket_visits WHERE order_id=o.id),deposit_paid_kopecks,balance_paid_at,coalesce((SELECT sum(amount) FROM closure_items WHERE order_id=o.id AND state='desk_due'),0),`+ledgerMatches+` FROM orders o WHERE id=$1`, id).Scan(&o.Version, &o.Amount, &o.Status, &o.BookingSource, &o.Refunded, &o.MoveRefund, &o.Quote, &o.Returned, &o.Selection.StartsAt, &o.ServerTime, &visited, &o.DepositPaid, &o.BalancePaidAt, &o.ClosureDue, &matches)
	if e == pgx.ErrNoRows {
		e = platform.Err(404, "not_found", "Заказ не найден")
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	view := map[string]any{"order_id": id, "version": o.Version, "quoted_kopecks": o.Amount, "currency": "RUB", "test_mode": true, "refund_enabled": false, "deposit_enabled": o.BookingSource == "web" && o.Quote.Deposit > 0}
	if o.BookingSource == "web" {
		results, err := s.reconcileOrders(ctx, tx, []string{id})
		if err != nil {
			platform.Fail(w, err)
			return
		}
		result := results[id]
		view["reconciliation"] = result
		if result.State == "mismatch" {
			matches = false
		}
	}
	switch {
	case o.BookingSource == "web" && !matches:
		view["state"] = "review"
	case o.Status == "confirmed" && (o.BookingSource == "web" || o.BookingSource == "cashier"):
		view["state"] = "paid"
		if o.due() > 0 {
			view["state"] = "partially_paid"
			view["balance_due_kopecks"] = o.due()
		}
		if len(o.Returned) > 0 && len(o.Returned) >= len(o.Quote.Resources) && o.ClosureDue == 0 && o.Refunded > 0 {
			view["state"] = "returned"
		}
		if o.ClosureDue > 0 {
			view["closure_due_kopecks"] = o.ClosureDue
		}
		view["refund_enabled"] = canRefundUnused(o, visited)
		if reviewType(o) == "after_start" && refundableSelection(o, visited, true) {
			view["late_refund_enabled"] = true
		}
		view["refunded_kopecks"] = o.Refunded + o.MoveRefund
		view["net_kopecks"] = o.received() - o.Refunded
		view["recorded_kopecks"] = o.received() + o.MoveRefund
	case o.Status == "confirmed":
		view["state"] = "manual_unrecorded"
	default:
		view["state"] = "no_sale"
	}
	platform.JSON(w, 200, view)
}
