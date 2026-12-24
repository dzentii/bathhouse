package booking

import (
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type refundLine struct {
	ID          string    `json:"refund_id"`
	Number      string    `json:"order_number,omitempty"`
	Order       string    `json:"order_id"`
	Bath        int32     `json:"bath_id"`
	Department  string    `json:"department_id"`
	Actor       string    `json:"actor_id"`
	ShiftNumber *string   `json:"shift_number,omitempty"`
	Shift       *string   `json:"shift_id,omitempty"`
	Method      string    `json:"method"`
	Seats       []int     `json:"seat_indices"`
	Amount      int64     `json:"refund_kopecks"`
	Withheld    int64     `json:"withheld_kopecks"`
	Reason      string    `json:"reason"`
	Comment     string    `json:"comment"`
	Created     time.Time `json:"created_at"`
}

// Include price credits in both the paginated register and its totals, just
// like the turnover report. A price adjustment does not return any seats.
const refundFilter = ` FROM (
 SELECT id,order_id,actor_id,shift_id,method,seat_indices,amount_kopecks,withheld_kopecks,reason,comment,created_at FROM test_refunds
 UNION ALL
 SELECT id,order_id,actor_id,shift_id,method,'{}'::integer[],-difference,0,'move_refund','',created_at
 FROM move_adjustments WHERE difference<0
 ) x JOIN orders o ON o.id=x.order_id
 JOIN departments_in_scope d ON d.id=o.department_id
 WHERE x.created_at>=$1 AND x.created_at<$2 AND ($7::uuid IS NULL OR x.order_id=$7)`

func (s *Service) refundRegister(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	from, to, err := parseReportPeriod(q)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	f, err := parseReportFilters(q)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	limit, offset, err := platform.Page(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	var order *string
	if id := q.Get("order_id"); id != "" {
		if orderNumber.MatchString(id) {
			key, e := s.resolveOrder(r.Context(), id)
			if e != nil {
				platform.Fail(w, e)
				return
			}
			id = key
		}
		if uuid.Validate(id) != nil {
			platform.Fail(w, platform.Bad("Некорректный номер заказа"))
			return
		}
		order = &id
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	tx, err := s.DB.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead})
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	args := []any{from, to.AddDate(0, 0, 1), a.RestrictedBaths(), a.BathIDs, f.bathID, f.departmentID, order}
	var count, amount, withheld int64
	err = tx.QueryRow(ctx, `WITH `+reportDepartments+`
 SELECT count(*),coalesce(sum(x.amount_kopecks),0),coalesce(sum(x.withheld_kopecks),0)`+refundFilter, args...).Scan(&count, &amount, &withheld)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	rows, err := tx.Query(ctx, `WITH `+reportDepartments+`
 SELECT x.id::text,o.order_number::text,x.order_id::text,d.bath_id,d.id,x.actor_id::text,(SELECT shift_number::text FROM cash_shifts WHERE id=x.shift_id),x.shift_id::text,x.method,
 x.seat_indices,x.amount_kopecks,x.withheld_kopecks,x.reason,x.comment,x.created_at`+refundFilter+
		` ORDER BY x.created_at DESC,x.id DESC LIMIT $8 OFFSET $9`, append(args, limit, offset)...)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[refundLine])
	if err != nil {
		platform.Fail(w, err)
		return
	}
	var ids []string
	for _, item := range items {
		if item.Method == "web" {
			ids = append(ids, item.Order)
		}
	}
	results, err := s.reconcileOrders(ctx, tx, ids)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	type line struct {
		refundLine
		Reconciliation *reconciliation `json:"reconciliation,omitempty"`
	}
	out := make([]line, len(items))
	for i, item := range items {
		out[i].refundLine = item
		if result, ok := results[item.Order]; ok {
			out[i].Reconciliation = &result
		}
	}
	platform.JSON(w, 200, map[string]any{"items": out, "limit": limit, "offset": offset, "count": count, "refund_kopecks": amount, "withheld_kopecks": withheld, "test_mode": true})
}
