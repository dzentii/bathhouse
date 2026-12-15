package booking

import (
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

type salesLine struct {
	BathID       int32  `json:"bath_id"`
	DepartmentID string `json:"department_id"`
	Method       string `json:"method"`
	Returned     int64  `json:"refunded_kopecks"`
	Count        int64  `json:"count"`
	Amount       int64  `json:"amount_kopecks"`
	Deposits     int64  `json:"deposits_kopecks"`
	Balances     int64  `json:"balances_kopecks"`
}

// Reconcile by confirmation timestamp rather than the date of the visit.
// Intervals are half-open so adjacent shifts cannot count a sale twice.
func (s *Service) salesReport(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	from, e1 := time.Parse(time.RFC3339, q.Get("from"))
	until, e2 := time.Parse(time.RFC3339, q.Get("until"))
	if e1 != nil || e2 != nil || from.Year() < 1 || until.Year() < 1 || !until.After(from) || until.Sub(from) > 14*24*time.Hour || from.Nanosecond()%1000 != 0 || until.Nanosecond()%1000 != 0 {
		platform.Fail(w, platform.Bad("Укажите from и until в RFC3339 с точностью до микросекунд, период до 14 суток"))
		return
	}
	filters, err := parseReportFilters(q)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	rows, err := s.DB.Query(ctx, `WITH `+reportDepartments+`
 SELECT d.bath_id,o.department_id,CASE WHEN o.booking_source='web' THEN 'web' ELSE o.test_tender END AS method,
 coalesce(sum(o.refund),0)::bigint,count(*) FILTER(WHERE o.refund=0),sum(o.amount_kopecks)::bigint,
 coalesce(sum(o.amount_kopecks) FILTER(WHERE part='deposit'),0)::bigint,
 coalesce(sum(o.amount_kopecks) FILTER(WHERE part='balance'),0)::bigint FROM (
 SELECT department_id,booking_source,test_tender,coalesce(nullif(deposit_paid_kopecks,0),amount_kopecks) AS amount_kopecks,0::bigint AS refund,
 CASE WHEN deposit_paid_kopecks>0 THEN 'deposit' ELSE 'full' END AS part FROM orders
 WHERE status='confirmed' AND booking_source IN ('web','cashier') AND confirmed_at>=$1 AND confirmed_at<$2
 UNION ALL SELECT department_id,booking_source,test_tender,amount_kopecks-deposit_paid_kopecks,0,'balance' FROM orders
 WHERE balance_paid_at>=$1 AND balance_paid_at<$2
 UNION ALL SELECT o.department_id,'cashier',x.test_tender,x.amount_kopecks,0,'overtime' FROM overtime_sales x JOIN orders o ON o.id=x.order_id
 WHERE x.confirmed_at>=$1 AND x.confirmed_at<$2
 UNION ALL SELECT o.department_id,o.booking_source,x.method,0,x.amount_kopecks,'refund' FROM test_refunds x JOIN orders o ON o.id=x.order_id
 WHERE x.created_at>=$1 AND x.created_at<$2
 ) o JOIN departments_in_scope d ON d.id=o.department_id
 GROUP BY 1,2,3 ORDER BY 1,2,3`, from, until, a.RestrictedBaths(), a.BathIDs, filters.bathID, filters.departmentID)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[salesLine])
	if err != nil {
		platform.Fail(w, err)
		return
	}
	var count, amount, returned, deposits, balances int64
	for _, line := range items {
		count += line.Count
		returned += line.Returned
		amount += line.Amount
		deposits += line.Deposits
		balances += line.Balances
	}
	platform.JSON(w, 200, map[string]any{"from": from, "until": until, "test_mode": true, "currency": "RUB", "count": count, "amount_kopecks": amount, "refunded_kopecks": returned, "net_kopecks": amount - returned, "deposits_kopecks": deposits, "balances_kopecks": balances, "items": items})
}
