package booking

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"banya.local/backend/internal/platform"
)

type dailyMetrics struct {
	ConfirmedWeb             int64 `json:"confirmed_web"`
	ConfirmedPhone           int64 `json:"confirmed_phone"`
	ConfirmedFrontDesk       int64 `json:"confirmed_front_desk"`
	ActiveHolds              int64 `json:"active_holds"`
	CancelledStaff           int64 `json:"cancelled_staff"`
	TestPaidKopecks          int64 `json:"test_paid_kopecks"`
	ConfirmedResourceSeconds int64 `json:"confirmed_resource_seconds"`
	HeldResourceSeconds      int64 `json:"held_resource_seconds"`
	BlockedResourceSeconds   int64 `json:"blocked_resource_seconds"`
}

func (m *dailyMetrics) add(other dailyMetrics) {
	m.ConfirmedWeb += other.ConfirmedWeb
	m.ConfirmedPhone += other.ConfirmedPhone
	m.ConfirmedFrontDesk += other.ConfirmedFrontDesk
	m.ActiveHolds += other.ActiveHolds
	m.CancelledStaff += other.CancelledStaff
	m.TestPaidKopecks += other.TestPaidKopecks
	m.ConfirmedResourceSeconds += other.ConfirmedResourceSeconds
	m.HeldResourceSeconds += other.HeldResourceSeconds
	m.BlockedResourceSeconds += other.BlockedResourceSeconds
}

type dailyDepartment struct {
	BathID         int32  `json:"bath_id"`
	BathName       string `json:"bath_name"`
	DepartmentID   string `json:"department_id"`
	DepartmentName string `json:"department_name"`
	Archived       bool   `json:"archived"`
	dailyMetrics
}

const reportDepartments = `departments_in_scope AS (
 SELECT id,bath_id,bath_name,name,archived FROM departments
 WHERE (NOT $3::boolean OR bath_id=ANY($4::integer[]))
   AND ($5::integer IS NULL OR bath_id=$5) AND ($6='' OR id=$6)
)`

const reportOrders = `report_orders AS (
 SELECT o.id,o.department_id,d.bath_id,o.starts_at,o.ends_at,o.booking_source,o.amount_kopecks,o.test_tender,
   CASE WHEN o.status='released' THEN 'cancelled' ELSE o.status END AS report_status,
   CASE WHEN o.status='confirmed' AND o.booking_source IN ('web','cashier') THEN CASE WHEN o.deposit_paid_kopecks>0 AND o.balance_paid_at IS NULL THEN o.deposit_paid_kopecks ELSE o.amount_kopecks END ELSE 0 END AS test_paid
 FROM departments_in_scope d JOIN orders o ON o.department_id=d.id
 WHERE o.starts_at >= $1::timestamptz AND o.starts_at < $2::timestamptz
   AND (o.status='confirmed' OR o.status='held' AND o.expires_at>transaction_timestamp()
        OR o.status='released' AND o.staff_actor_id IS NOT NULL)
)`

// Every subtotal comes from the same statement snapshot. Order counts belong
// to the visit start date, while usage belongs to the part inside the day.
const dailyReportQuery = `WITH ` + reportDepartments + `, ` + reportOrders + `, report_days AS (
 SELECT * FROM unnest($7::timestamptz[], $8::timestamptz[]) WITH ORDINALITY AS dates(start_at,end_at,day_no)
), daily_orders AS (
 SELECT day_no,department_id,
   count(*) FILTER (WHERE report_status='confirmed' AND booking_source='web') AS confirmed_web,
   count(*) FILTER (WHERE report_status='confirmed' AND booking_source='phone') AS confirmed_phone,
   count(*) FILTER (WHERE report_status='confirmed' AND booking_source IN ('front_desk','cashier')) AS confirmed_front_desk,
   count(*) FILTER (WHERE report_status='held') AS active_holds,
   count(*) FILTER (WHERE report_status='cancelled') AS cancelled_staff,
   sum(test_paid) AS test_paid
 FROM report_orders JOIN report_days ON starts_at>=start_at AND starts_at<end_at GROUP BY day_no,department_id
), allocation_usage AS (
 SELECT day_no,o.department_id,
   floor(extract(epoch FROM sum(u.duration) FILTER (WHERE o.status='confirmed'))) AS confirmed_seconds,
   floor(extract(epoch FROM sum(u.duration) FILTER (WHERE o.status='held'))) AS held_seconds
 FROM departments_in_scope d
 JOIN orders o ON o.department_id=d.id
 JOIN allocations a ON a.order_id=o.id AND a.active AND a.span && tstzrange($1,$2,'[)')
 JOIN report_days ON o.starts_at<end_at AND o.ends_at>start_at
 CROSS JOIN LATERAL (
   SELECT least(upper(a.span),o.ends_at,end_at) - greatest(lower(a.span),o.starts_at,start_at) AS duration
 ) u
 WHERE o.starts_at < $2 AND o.ends_at > $1 AND u.duration > interval '0'
   AND (o.status='confirmed' OR o.status='held' AND o.expires_at>transaction_timestamp())
 GROUP BY day_no,o.department_id
), block_usage AS (
 SELECT day_no,b.department_id,
   floor(sum(extract(epoch FROM least(b.ends_at,end_at)-greatest(b.starts_at,start_at)) * cardinality(b.resource_ids))) AS blocked_seconds
 FROM departments_in_scope d JOIN resource_blocks b ON b.department_id=d.id
 JOIN report_days ON b.starts_at<end_at AND b.ends_at>start_at
 WHERE b.active AND b.starts_at < $2 AND b.ends_at > $1
 GROUP BY day_no,b.department_id
)
SELECT dates.day_no,d.bath_id,d.bath_name,d.id,d.name,d.archived,
 COALESCE(o.confirmed_web,0),COALESCE(o.confirmed_phone,0),COALESCE(o.confirmed_front_desk,0),
 COALESCE(o.active_holds,0),COALESCE(o.cancelled_staff,0),COALESCE(o.test_paid,0)::bigint,
 COALESCE(a.confirmed_seconds,0)::bigint,COALESCE(a.held_seconds,0)::bigint,COALESCE(b.blocked_seconds,0)::bigint
FROM departments_in_scope d CROSS JOIN report_days dates
LEFT JOIN daily_orders o ON o.department_id=d.id AND o.day_no=dates.day_no
LEFT JOIN allocation_usage a ON a.department_id=d.id AND a.day_no=dates.day_no
LEFT JOIN block_usage b ON b.department_id=d.id AND b.day_no=dates.day_no
WHERE NOT d.archived OR a.department_id IS NOT NULL OR b.department_id IS NOT NULL
 OR COALESCE(o.confirmed_web+o.confirmed_phone+o.confirmed_front_desk+o.active_holds+o.cancelled_staff,0)>0
ORDER BY dates.day_no,d.bath_id,d.id`

type reportFilters struct {
	bathID       *int32
	departmentID string
}

func parseReportDate(query url.Values, field string) (time.Time, error) {
	value := query.Get(field)
	date, err := time.ParseInLocation(time.DateOnly, value, Location)
	if err != nil || date.Year() < 1 || date.AddDate(0, 0, 1).Year() > 9999 || date.Format(time.DateOnly) != value {
		return time.Time{}, platform.Bad(field + " должен иметь формат YYYY-MM-DD")
	}
	return date, nil
}

func parseReportFilters(query url.Values) (reportFilters, error) {
	filters := reportFilters{departmentID: query.Get("department_id")}
	if value := query.Get("bath_id"); value != "" {
		id, err := strconv.ParseInt(value, 10, 32)
		if err != nil || id < 1 {
			return filters, platform.Bad("Некорректный bath_id")
		}
		parsed := int32(id)
		filters.bathID = &parsed
	}
	if !platform.SafeText(filters.departmentID, 0, 80, false) {
		return filters, platform.Bad("Некорректный department_id")
	}
	return filters, nil
}

func loadDailyReport(ctx context.Context, db queryer, date time.Time, filters reportFilters) ([]dailyDepartment, dailyMetrics, error) {
	days, err := loadReportDays(ctx, db, date, date, filters)
	if err != nil {
		return nil, dailyMetrics{}, err
	}
	return days[0].departments, days[0].totals, nil
}

type dayBreakdown struct {
	date        time.Time
	totals      dailyMetrics
	departments []dailyDepartment
}

// Pass local midnight boundaries explicitly so PostgreSQL's session time zone
// cannot change the date of a sale or the duration assigned to a day.
func loadReportDays(ctx context.Context, db queryer, from, to time.Time, filters reportFilters) ([]dayBreakdown, error) {
	var days []dayBreakdown
	var starts, ends []time.Time
	for date := from; !date.After(to); date = date.AddDate(0, 0, 1) {
		days = append(days, dayBreakdown{date: date, departments: []dailyDepartment{}})
		starts = append(starts, date)
		ends = append(ends, date.AddDate(0, 0, 1))
	}
	actor := platform.CurrentAdmin(ctx)

	rows, err := db.Query(ctx, dailyReportQuery, from, to.AddDate(0, 0, 1), actor.RestrictedBaths(), actor.BathIDs, filters.bathID, filters.departmentID, starts, ends)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var day int
		var d dailyDepartment
		err := rows.Scan(&day, &d.BathID, &d.BathName, &d.DepartmentID, &d.DepartmentName, &d.Archived,
			&d.ConfirmedWeb, &d.ConfirmedPhone, &d.ConfirmedFrontDesk, &d.ActiveHolds, &d.CancelledStaff,
			&d.TestPaidKopecks, &d.ConfirmedResourceSeconds, &d.HeldResourceSeconds, &d.BlockedResourceSeconds)
		if err != nil {
			return nil, err
		}
		bucket := &days[day-1]
		bucket.totals.add(d.dailyMetrics)
		bucket.departments = append(bucket.departments, d)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return days, nil
}

func (s *Service) dailyReport(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	date, err := parseReportDate(query, "date")
	if err != nil {
		platform.Fail(w, err)
		return
	}
	filters, err := parseReportFilters(query)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	departments, totals, err := loadDailyReport(r.Context(), s.DB, date, filters)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, http.StatusOK, map[string]any{
		"date": date.Format(time.DateOnly), "from": date, "until": date.AddDate(0, 0, 1), "time_zone": Location.String(),
		"currency": "RUB", "test_mode": true, "totals": totals, "departments": departments,
	})
}
