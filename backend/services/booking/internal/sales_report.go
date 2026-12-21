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
	rows, err := s.DB.Query(ctx, moneyEvents+`SELECT bath_id,department_id,method,sum(refund)::bigint,count(*) FILTER(WHERE kind NOT IN ('refund','move_refund')),sum(gross)::bigint,
 coalesce(sum(gross) FILTER(WHERE kind='deposit'),0)::bigint,
 coalesce(sum(gross) FILTER(WHERE kind='balance'),0)::bigint FROM entries
 GROUP BY 1,2,3 ORDER BY 1,2,3`, reportArgs(ctx, from, until, filters)...)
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
