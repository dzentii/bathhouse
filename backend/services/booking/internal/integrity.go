package booking

import (
	"context"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type finding struct {
	ShiftNumber string `json:"shift_number,omitempty"`
	Code        string `json:"code"`
	Bath        int32  `json:"bath_id"`
	Department  string `json:"department_id,omitempty"`
	Number      string `json:"order_number,omitempty"`
	Order       string `json:"order_id,omitempty"`
	Shift       string `json:"shift_id,omitempty"`
	Version     int64  `json:"version,omitempty"`
	Action      string `json:"action"`
	Difference  *int64 `json:"difference_kopecks,omitempty"`
}
type inspection struct {
	Items    []finding `json:"items"`
	Scanned  int       `json:"scanned"`
	Next     string    `json:"next_after_id,omitempty"`
	Complete bool      `json:"complete"`
}

func (s *Service) issues(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f, err := parseReportFilters(q)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	a := platform.CurrentAdmin(r.Context())
	if f.bathID != nil && !a.CanAccessBath(*f.bathID) {
		platform.Fail(w, platform.Err(404, "not_found", "Баня не найдена"))
		return
	}
	scope, after, order := q.Get("scope"), q.Get("after_id"), q.Get("order_id")
	if orderNumber.MatchString(order) {
		id, e := s.resolveOrder(r.Context(), order)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		order = id
	}
	if scope == "" {
		scope = "orders"
	}
	limit := 50
	if q.Has("limit") {
		limit, err = strconv.Atoi(q.Get("limit"))
	}
	if err != nil || limit < 1 || limit > 100 || after != "" && uuid.Validate(after) != nil || order != "" && (scope != "orders" || after != "" || uuid.Validate(order) != nil) || scope == "shifts" && f.departmentID != "" {
		platform.Fail(w, platform.Bad("Проверьте параметры проверки"))
		return
	}
	page := inspection{Items: []finding{}, Complete: true}
	switch scope {
	case "orders":
		err = s.inspectOrders(r.Context(), f, after, order, limit, &page)
	case "shifts":
		err = s.inspectShifts(r.Context(), f, after, limit, &page)
	case "catalog":
		if f.bathID == nil || after != "" || q.Has("limit") {
			err = platform.Bad("Для каталога укажите bath_id без пагинации")
		} else {
			err = s.inspectCatalog(r.Context(), f, &page)
		}
	default:
		err = platform.Bad("Укажите orders, shifts или catalog")
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, page)
}
func (s *Service) inspectCatalog(ctx context.Context, f reportFilters, p *inspection) error {
	view, err := s.catalogSales(ctx, int(*f.bathID), "")
	if err != nil {
		return err
	}
	rows, err := s.DB.Query(ctx, "SELECT id,mode,archived FROM departments WHERE bath_id=$1 AND ($2='' OR id=$2) ORDER BY id", f.bathID, f.departmentID)
	if err != nil {
		return err
	}
	defer rows.Close()
	type projection struct {
		mode     string
		archived bool
	}
	known := map[string]projection{}
	for rows.Next() {
		var id string
		var d projection
		if err = rows.Scan(&id, &d.mode, &d.archived); err != nil {
			return err
		}
		known[id] = d
	}
	if err = rows.Err(); err != nil {
		return err
	}
	for _, item := range view.Items {
		if f.departmentID != "" && item.ID != f.departmentID {
			continue
		}
		p.Scanned++
		d, ok := known[item.ID]
		delete(known, item.ID)
		x := finding{Bath: *f.bathID, Department: item.ID, Version: item.Version, Action: "review"}
		switch {
		case item.Sync != "ready":
			x.Code = "sync_" + item.Sync
		case !ok && item.Mode != "info":
			x.Code = "booking_missing"
		case ok && (d.mode != item.Mode || d.archived == (view.Active && item.Active)):
			x.Code = "projection_mismatch"
		default:
			continue
		}
		if item.Sync == "error" {
			x.Action = "sync_retry"
		}
		p.Items = append(p.Items, x)
	}
	for id := range known {
		p.Scanned++
		p.Items = append(p.Items, finding{Code: "catalog_missing", Bath: *f.bathID, Department: id, Action: "review"})
	}
	slices.SortFunc(p.Items, func(a, b finding) int { return strings.Compare(a.Department, b.Department) })
	return nil
}
func (s *Service) inspectShifts(ctx context.Context, f reportFilters, after string, limit int, p *inspection) error {
	args := shiftScope(platform.CurrentAdmin(ctx))
	rows, err := s.DB.Query(ctx, shiftSQL+` AND ($4::int IS NULL OR s.bath_id=$4) AND ($5='' OR s.id>nullif($5,'')::uuid) ORDER BY s.id LIMIT $6`, append(args, f.bathID, after, limit+1)...)
	if err != nil {
		return err
	}
	shifts, err := pgx.CollectRows(rows, pgx.RowToStructByPos[cashShift])
	if err != nil {
		return err
	}
	if len(shifts) > limit {
		p.Next = shifts[limit-1].ID
		shifts = shifts[:limit]
	}
	p.Scanned = len(shifts)
	for _, x := range shifts {
		item := finding{ShiftNumber: x.Number, Shift: x.ID, Bath: x.Bath, Version: x.Version, Action: "review"}
		switch {
		case x.Overnight:
			item.Code = "overnight_shift"
		case x.Difference != nil && *x.Difference != 0:
			item.Code = "cash_discrepancy"
			item.Difference = x.Difference
		default:
			continue
		}
		p.Items = append(p.Items, item)
	}
	return nil
}

// Scan a bounded page of source orders, not a page of anomalies. The
// cursor must advance even if the whole page is healthy.
const inspectOrdersSQL = `WITH page AS MATERIALIZED(
 SELECT o.* FROM orders o JOIN departments d ON d.id=o.department_id
 WHERE (NOT $1 OR d.bath_id=ANY($2::integer[])) AND ($3::int IS NULL OR d.bath_id=$3) AND ($4='' OR d.id=$4)
 AND ($5='' OR o.id>nullif($5,'')::uuid) AND ($6='' OR o.id=nullif($6,'')::uuid)
 ORDER BY o.id LIMIT $7
 ) SELECT o.order_number::text,o.id::text,o.version,o.department_id,o.status,o.booking_source,o.starts_at,o.ends_at,o.quote->>'gender',
 o.returned_seats,o.amount_kopecks,o.refunded_kopecks,o.move_refund_kopecks,o.deposit_paid_kopecks,o.balance_paid_at,
 coalesce(o.ticket_hash,''),o.ticket_generation,o.ticket_expires_at,
 ARRAY(SELECT z->>'id' FROM jsonb_array_elements(o.quote->'resources') z),
 ARRAY(SELECT resource_id FROM allocations WHERE order_id=o.id AND active ORDER BY resource_id),
 EXISTS(SELECT FROM jsonb_array_elements(o.quote->'resources') z WHERE NOT EXISTS(SELECT FROM resources r WHERE r.department_id=o.department_id AND r.id=z->>'id')),
 EXISTS(SELECT FROM allocations x WHERE x.order_id=o.id AND x.active AND (lower(x.span)<>o.starts_at OR upper(x.span)<o.ends_at)),
 o.status='held' AND o.expires_at<=transaction_timestamp(),
 EXISTS(SELECT FROM payment_decisions WHERE order_id=o.id AND status='accepted'),` + ledgerMatches + `,
 EXISTS(SELECT FROM ticket_visits v WHERE v.order_id=o.id AND v.exited_at IS NULL),
 EXISTS(SELECT FROM ticket_visits v WHERE v.order_id=o.id AND v.exited_at IS NULL AND (v.seat_index=ANY(o.returned_seats) OR v.seat_index=0 AND cardinality(o.returned_seats)>0)),
 EXISTS(SELECT FROM closure_items WHERE order_id=o.id AND state='desk_due'),
 EXISTS(SELECT FROM refund_checks WHERE order_id=o.id AND requested_at<=transaction_timestamp()-interval '10 minutes'),
 coalesce((SELECT sum(amount_kopecks) FROM test_refunds WHERE order_id=o.id),0),
 coalesce((SELECT sum(withheld_kopecks) FROM test_refunds WHERE order_id=o.id),0),
 ARRAY(SELECT unnest(seat_indices) FROM test_refunds WHERE order_id=o.id UNION ALL SELECT unnest(seats) FROM closure_items WHERE order_id=o.id AND state='desk_due'),
 EXISTS(SELECT FROM (
 SELECT o.shift_id,o.confirmed_at at,o.test_tender method WHERE o.status='confirmed' AND o.booking_source='cashier'
 UNION ALL SELECT shift_id,created_at,method FROM move_adjustments WHERE order_id=o.id AND method<>'web'
 UNION ALL SELECT shift_id,confirmed_at,test_tender FROM overtime_sales WHERE order_id=o.id
 UNION ALL SELECT shift_id,created_at,method FROM test_refunds WHERE order_id=o.id AND method<>'web'
 ) m LEFT JOIN cash_shifts s ON s.id=m.shift_id WHERE s.id IS NULL OR s.bath_id<>d.bath_id OR m.at<s.opened_at OR m.at>s.closed_at OR m.method NOT IN ('cash','card')),
 o.cancellation_requested_at IS NOT NULL AND o.cancellation_reviewed_at IS NULL
 FROM page o JOIN departments d ON d.id=o.department_id ORDER BY o.id`

type orderProbe struct {
	number, id, department, status, source, hash                                                       string
	version, amount, refund, moveRefund, deposit, recorded, withheld                                   int64
	start, end                                                                                         time.Time
	paid, expiry                                                                                       *time.Time
	gender                                                                                             *string
	generation                                                                                         int
	returned, refundSeats                                                                              []int
	resources, active                                                                                  []string
	missing, span, expired, accepted, ledger, inside, invalidVisit, desk, overdue, shift, cancellation bool
}

func readProbe(row pgx.CollectableRow) (x orderProbe, err error) {
	err = row.Scan(&x.number, &x.id, &x.version, &x.department, &x.status, &x.source, &x.start, &x.end, &x.gender, &x.returned, &x.amount, &x.refund, &x.moveRefund, &x.deposit, &x.paid, &x.hash, &x.generation, &x.expiry, &x.resources, &x.active, &x.missing, &x.span, &x.expired, &x.accepted, &x.ledger, &x.inside, &x.invalidVisit, &x.desk, &x.overdue, &x.recorded, &x.withheld, &x.refundSeats, &x.shift, &x.cancellation)
	return
}
func (x orderProbe) badRefund() bool {
	total := x.amount
	if x.deposit > 0 && x.paid == nil {
		total = x.deposit
	}
	a, b := slices.Sorted(slices.Values(x.returned)), slices.Sorted(slices.Values(x.refundSeats))
	if !slices.Equal(a, b) || x.refund != x.recorded || x.refund+x.withheld > total {
		return true
	}
	for i, n := range a {
		if n < 1 || n > max(1, len(x.resources)) || i > 0 && a[i-1] == n {
			return true
		}
	}
	return len(a) > 0 && !x.desk && len(a) >= max(1, len(x.resources)) && x.refund+x.withheld != total
}
func (x orderProbe) stale() []string {
	var stale []string
	if x.inside || x.badRefund() || x.source == "web" && !x.ledger {
		return nil
	}
	if (x.status == "expired" || x.status == "released") && !x.accepted {
		return x.active
	}
	if x.status == "confirmed" {
		seen := map[string]bool{}
		for _, id := range x.resources {
			if id == "" || seen[id] {
				return nil
			}
			seen[id] = true
		}
		for _, n := range x.returned {
			if n <= len(x.resources) && slices.Contains(x.active, x.resources[n-1]) {
				stale = append(stale, x.resources[n-1])
			}
		}
	}
	return stale
}

func (s *Service) inspectOrders(ctx context.Context, f reportFilters, after, id string, limit int, p *inspection) error {
	a := platform.CurrentAdmin(ctx)
	tx, err := s.DB.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, inspectOrdersSQL, a.RestrictedBaths(), a.BathIDs, f.bathID, f.departmentID, after, id, limit+1)
	if err != nil {
		return err
	}
	orders, err := pgx.CollectRows(rows, readProbe)
	if err != nil {
		return err
	}
	if id != "" && len(orders) == 0 {
		return platform.Err(404, "not_found", "Заказ не найден")
	}
	if len(orders) > limit {
		p.Next = orders[limit-1].id
		orders = orders[:limit]
	}
	p.Scanned = len(orders)
	deps := map[string]Department{}
	var ids []string
	for _, o := range orders {
		if _, ok := deps[o.department]; !ok {
			d, e := loadDepartment(ctx, tx, o.department, false, true)
			if e != nil {
				return e
			}
			deps[o.department] = d
		}
		if o.source == "web" {
			ids = append(ids, o.id)
		}
	}
	bank, err := s.reconcileOrders(ctx, tx, ids)
	if err != nil {
		return err
	}
	for _, x := range orders {
		d := deps[x.department]
		report := func(code, action string) {
			p.Items = append(p.Items, finding{Code: code, Bath: int32(d.BathID), Department: x.department, Order: x.id, Number: x.number, Version: x.version, Action: action})
		}
		state := bank[x.id].State
		if state == "unavailable" {
			p.Complete = false
			report("payment_unavailable", "review")
		}
		if state == "mismatch" || x.source == "web" && !x.ledger {
			report("payment_mismatch", "review")
		}
		if x.status != "confirmed" && (x.accepted || bank[x.id].Captured) {
			report("payment_unconfirmed", "review")
		}
		if state == "payment_pending" || state == "refund_pending" {
			report(state, "review")
		}
		if x.expired {
			action := "review"
			if x.allows("expire_hold", state) {
				action = "expire_hold"
			}
			report("expired_hold", action)
		}
		if x.cancellation {
			report("cancellation_requested", "review")
		}
		if x.shift {
			report("shift_mismatch", "review")
		}
		if x.desk {
			report("desk_refund_due", "review")
		}
		if x.badRefund() {
			report("refund_mismatch", "review")
		}
		if x.overdue || state == "refund_not_received" {
			action := "review"
			if x.allows("retry_refund_check", state) {
				action = "retry_refund_check"
			}
			report("refund_overdue", action)
		}
		if x.missing {
			report("resource_missing", "review")
		}
		due := x.deposit > 0 && x.paid == nil && len(x.returned) == 0
		if due {
			report("balance_due", "review")
			if x.status == "confirmed" && !x.start.After(d.ServerTime) {
				report("balance_overdue", "review")
			}
		}
		confirmed := x.status == "confirmed"
		if confirmed && (x.source == "web" || x.source == "cashier") && !due && len(x.returned) < max(1, len(x.resources)) {
			if x.hash == "" || x.expiry == nil {
				report("ticket_missing", "review")
			} else if !platform.Equal(x.hash, platform.Hash(s.ticketToken(x.id, x.generation))) {
				report("ticket_mismatch", "review")
			}
		}
		if x.invalidVisit || x.inside && (!confirmed || due || x.hash == "") {
			report("invalid_active_visit", "review")
		}
		if x.inside && !x.end.After(d.ServerTime) {
			report("visit_overdue", "review")
		}
		var expected []string
		if confirmed || x.status == "held" {
			for i, r := range x.resources {
				if !slices.Contains(x.returned, i+1) {
					expected = append(expected, r)
				}
			}
			if len(expected) > 0 && x.end.After(d.ServerTime) {
				gender, e := allowedSlot(d, Selection{StartsAt: x.start, EndsAt: x.end})
				if e != nil || x.gender != nil && gender != *x.gender {
					report("schedule_mismatch", "review")
				}
			}
		}
		if x.span || !slices.Equal(slices.Sorted(slices.Values(expected)), slices.Sorted(slices.Values(x.active))) {
			action := "review"
			if x.allows("release_stale", state) {
				action = "release_stale"
			}
			report("allocation_mismatch", action)
		}
	}
	return nil
}

func (x orderProbe) allows(action, state string) bool {
	if action == "retry_refund_check" {
		return x.source == "web" && x.status == "confirmed" && x.refund+x.moveRefund > 0 && x.ledger && !x.badRefund() && (state == "refund_not_received" || x.overdue && (state == "matched" || state == "mock" || state == "refund_pending"))
	}
	if x.source == "web" && state != "mock" && state != "matched" {
		return false
	}
	if x.inside || x.badRefund() {
		return false
	}
	switch action {
	case "expire_hold":
		return x.expired && !x.accepted && (x.source != "web" || x.ledger)
	case "release_stale":
		return len(x.stale()) > 0 && !x.missing
	}
	return false
}
