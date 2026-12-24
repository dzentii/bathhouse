package booking

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
)

type reportOrder struct {
	Attendance   json.RawMessage `json:"attendance,omitempty"`
	TestTender   string          `json:"test_tender,omitempty"`
	Number       string          `json:"order_number,omitempty"`
	ID           string          `json:"order_id"`
	BathID       int32           `json:"bath_id"`
	DepartmentID string          `json:"department_id"`
	StartsAt     time.Time       `json:"starts_at"`
	EndsAt       time.Time       `json:"ends_at"`
	Source       string          `json:"booking_source"`
	Status       string          `json:"status"`
	QuotedAmount int64           `json:"quoted_kopecks"`
	TestPaid     int64           `json:"test_paid_kopecks"`
}

type reportOrderCursor struct {
	StartsAt time.Time `json:"after_start"`
	OrderID  string    `json:"after_order_id"`
}

const reportOrderDetailsQuery = `WITH ` + reportDepartments + `, ` + reportOrders + `
 ,page AS MATERIALIZED (SELECT * FROM report_orders
WHERE ($7='' OR report_status=$7) AND ($8='' OR booking_source=$8)
  AND ($9::timestamptz IS NULL OR (starts_at,id)>($9,$10::uuid))
ORDER BY starts_at,id LIMIT $11)
 SELECT o.order_number::text,p.id::text,p.bath_id,p.department_id,p.starts_at,p.ends_at,p.booking_source,p.report_status,p.amount_kopecks,p.test_paid,p.test_tender,
 CASE WHEN ` + eligibleTicketSQL + ` THEN ` + attendanceSQL + ` END
 FROM page p JOIN orders o ON o.id=p.id ORDER BY p.starts_at,p.id`

func (s *Service) reportOrderDetails(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	from, to, err := parseReportPeriod(query)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	filters, err := parseReportFilters(query)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	status := query.Get("status")
	switch status {
	case "", "confirmed", "held", "cancelled":
	default:
		platform.Fail(w, platform.Bad("Неизвестный статус для сверки отчёта"))
		return
	}
	source := query.Get("booking_source")
	switch source {
	case "", "web", "phone", "front_desk", "cashier":
	default:
		platform.Fail(w, platform.Bad("Неизвестный канал брони"))
		return
	}
	limit := 50
	if value := query.Get("limit"); value != "" {
		limit, err = strconv.Atoi(value)
		if err != nil || limit < 1 || limit > 100 {
			platform.Fail(w, platform.Bad("limit должен быть от 1 до 100"))
			return
		}
	}
	var afterStart *time.Time
	var afterID *string
	start, id := query.Get("after_start"), query.Get("after_order_id")
	if start != "" || id != "" {
		startTime, timeErr := time.Parse(time.RFC3339Nano, start)
		orderID, idErr := uuid.Parse(id)
		if timeErr != nil || idErr != nil {
			platform.Fail(w, platform.Bad("Укажите after_start в формате RFC3339 и after_order_id в формате UUID"))
			return
		}
		canonicalID := orderID.String()
		afterStart, afterID = &startTime, &canonicalID
	}
	ctx := r.Context()
	actor := platform.CurrentAdmin(ctx)
	rows, err := s.DB.Query(ctx, reportOrderDetailsQuery, from, to.AddDate(0, 0, 1), actor.RestrictedBaths(), actor.BathIDs,
		filters.bathID, filters.departmentID, status, source, afterStart, afterID, limit+1)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer rows.Close()
	items := make([]reportOrder, 0, limit+1)
	for rows.Next() {
		var o reportOrder
		if err = rows.Scan(&o.Number, &o.ID, &o.BathID, &o.DepartmentID, &o.StartsAt, &o.EndsAt, &o.Source, &o.Status, &o.QuotedAmount, &o.TestPaid, &o.TestTender, &o.Attendance); err != nil {
			platform.Fail(w, err)
			return
		}
		items = append(items, o)
	}
	if err = rows.Err(); err != nil {
		platform.Fail(w, err)
		return
	}
	var next *reportOrderCursor
	if len(items) > limit {
		items = items[:limit]
		last := items[limit-1]
		next = &reportOrderCursor{StartsAt: last.StartsAt, OrderID: last.ID}
	}
	platform.JSON(w, http.StatusOK, map[string]any{
		"from": from.Format(time.DateOnly), "to": to.Format(time.DateOnly), "time_zone": Location.String(),
		"currency": "RUB", "test_mode": true, "limit": limit, "next": next, "items": items,
	})
}
