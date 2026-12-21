package booking

import (
	"context"
	"sort"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

type traffic struct {
	Reserved     int64 `json:"reserved_resources"`
	Expected     int64 `json:"expected_guests"`
	Entered      int64 `json:"entered_guests"`
	Inside       int64 `json:"inside_guests"`
	Late         int64 `json:"late_guests"`
	Absent       int64 `json:"no_show_guests"`
	ExtraSeconds int64 `json:"overtime_guest_seconds"`
	Cancelled    int64 `json:"released_orders"`
	Facility     int64 `json:"facility_orders"`
	Manual       int64 `json:"staff_cancellations"`
	Expired      int64 `json:"expired_holds"`
}

func (a *traffic) add(b traffic) {
	a.Reserved += b.Reserved
	a.Expected += b.Expected
	a.Entered += b.Entered
	a.Inside += b.Inside
	a.Late += b.Late
	a.Absent += b.Absent
	a.ExtraSeconds += b.ExtraSeconds
	a.Cancelled += b.Cancelled
	a.Facility += b.Facility
	a.Manual += b.Manual
	a.Expired += b.Expired
}

type sessionLine struct {
	Bath       int32     `json:"bath_id"`
	Department string    `json:"department_id"`
	Mode       string    `json:"mode"`
	Start      time.Time `json:"starts_at"`
	End        time.Time `json:"ends_at"`
	Capacity   int       `json:"reference_resources"`
	traffic
}
type closingLine struct {
	Register   *int32    `json:"register_number,omitempty"`
	Bath       int32     `json:"bath_id"`
	Shift      string    `json:"shift_id"`
	Closed     time.Time `json:"closed_at"`
	Expected   int64     `json:"expected_kopecks"`
	Actual     int64     `json:"actual_kopecks"`
	Difference int64     `json:"difference_kopecks"`
}
type performance struct {
	At         time.Time     `json:"calculated_at"`
	Money      turnover      `json:"turnover"`
	Attendance traffic       `json:"attendance"`
	Entries    []moneyGroup  `json:"movements"`
	Sessions   []sessionLine `json:"sessions"`
	Closings   []closingLine `json:"closed_shifts"`
}

// The unit of observation is a scheduled interval, or a local day for
// walk-ins. Count actual arrivals even when a closure subsequently refunded
// a visitor. A cancellation must not generate a no-show.
const trafficSQL = `WITH ` + reportDepartments + `, facts AS (
 SELECT d.bath_id,d.id,d.mode,
 CASE WHEN d.mode='info' THEN date_trunc('day',o.starts_at,'Asia/Yekaterinburg') ELSE o.starts_at END start_at,
 CASE WHEN d.mode='info' THEN date_trunc('day',o.starts_at,'Asia/Yekaterinburg')+interval '24 hours' ELSE o.ends_at END end_at,
 CASE WHEN o.status='confirmed' THEN greatest(0,jsonb_array_length(o.quote->'resources')-cardinality(o.returned_seats)) ELSE 0 END reserved,
 CASE WHEN ` + eligibleTicketSQL + ` THEN greatest(0,` + activeGuestsSQL + `) ELSE 0 END expected,
 v.entered,v.inside,v.late,v.extra,v.valid_entries,o.ends_at<=transaction_timestamp() ended,
 o.status='released' released,EXISTS(SELECT FROM closure_items WHERE order_id=o.id) facility,
 EXISTS(SELECT FROM order_history WHERE order_id=o.id AND action='order.staff_cancelled') manual,
 o.status='expired' AND o.held_at IS NOT NULL expired
 FROM departments_in_scope scope JOIN departments d ON d.id=scope.id JOIN orders o ON o.department_id=d.id
 CROSS JOIN LATERAL (
 SELECT coalesce(sum(n),0) entered,coalesce(sum(n) FILTER(WHERE exited_at IS NULL),0) inside,
 coalesce(sum(n) FILTER(WHERE entered_at>o.starts_at AND d.mode<>'info'),0) late,
 coalesce(sum(n) FILTER(WHERE NOT seat_index=ANY(o.returned_seats)),0) valid_entries,
 coalesce(sum(n*greatest(0,floor(extract(epoch FROM coalesce(exited_at,transaction_timestamp())-o.ends_at)))),0) extra
 FROM (SELECT seat_index,entered_at,exited_at,` + visitGuestCount + ` n FROM ticket_visits v WHERE v.order_id=o.id) scans
 ) v
 WHERE o.starts_at>=$1 AND o.starts_at<$2 AND o.status IN ('confirmed','released','expired')
 ) SELECT bath_id,id,mode,start_at,end_at,sum(reserved),sum(expected),sum(entered),sum(inside),sum(late),
 sum(CASE WHEN mode<>'info' AND ended THEN greatest(0,expected-valid_entries) ELSE 0 END),sum(extra),
 count(*) FILTER(WHERE released),count(*) FILTER(WHERE facility),count(*) FILTER(WHERE manual),count(*) FILTER(WHERE expired)
 FROM facts GROUP BY 1,2,3,4,5 LIMIT 20001`

func reportLimit() error {
	return platform.Err(413, "report_limit", "Сократите период или выберите отделение")
}
func loadPerformance(ctx context.Context, tx pgx.Tx, from, to, now time.Time, f reportFilters) (*performance, error) {
	args := reportArgs(ctx, from, to.AddDate(0, 0, 1), f)
	v := &performance{At: now, Closings: []closingLine{}, Sessions: []sessionLine{}}
	var err error
	v.Entries, err = loadMoney(ctx, tx, args)
	if err != nil {
		return nil, err
	}
	if len(v.Entries) > 20000 {
		return nil, reportLimit()
	}
	for _, line := range v.Entries {
		v.Money.add(line)
	}
	// Compare each closed shift in full, even if it opened before midnight.
	// A department filter cannot be applied to a shared cash drawer.
	if f.departmentID == "" {
		actor := platform.CurrentAdmin(ctx)
		rows, e := tx.Query(ctx, shiftSQL+`AND s.closed_at>=$4 AND s.closed_at<$5 AND ($6::int IS NULL OR s.bath_id=$6) ORDER BY s.closed_at,s.id LIMIT 20001`, append(shiftScope(actor), from, to.AddDate(0, 0, 1), f.bathID)...)
		if e != nil {
			return nil, e
		}
		shifts, e := pgx.CollectRows(rows, pgx.RowToStructByPos[cashShift])
		if e != nil {
			return nil, e
		}
		if len(shifts) > 20000 {
			return nil, reportLimit()
		}
		for _, sh := range shifts {
			v.Closings = append(v.Closings, closingLine{sh.Register, sh.Bath, sh.ID, *sh.Closed, sh.Expected, *sh.Actual, *sh.Difference})
		}
	}
	rows, err := tx.Query(ctx, trafficSQL, args...)
	if err != nil {
		return nil, err
	}
	type key struct {
		department string
		start, end int64
	}
	seen := map[key]bool{}
	for rows.Next() {
		var x sessionLine
		err = rows.Scan(&x.Bath, &x.Department, &x.Mode, &x.Start, &x.End, &x.Reserved, &x.Expected, &x.Entered, &x.Inside, &x.Late, &x.Absent, &x.ExtraSeconds, &x.Cancelled, &x.Facility, &x.Manual, &x.Expired)
		if err != nil {
			rows.Close()
			return nil, err
		}
		seen[key{x.Department, x.Start.UnixMicro(), x.End.UnixMicro()}] = true
		v.Sessions = append(v.Sessions, x)
		v.Attendance.add(x.traffic)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if len(v.Sessions) > 20000 {
		return nil, reportLimit()
	}
	// No historical capacity is inferred from today's layout. Expose the
	// reference size and add unbooked sessions only for current/future dates.
	rows, err = tx.Query(ctx, `SELECT id,bath_id,mode,archived,schedule,(SELECT count(*) FROM resources r WHERE r.department_id=d.id AND r.active)
 FROM departments d WHERE (NOT $1 OR bath_id=ANY($2::integer[])) AND ($3::integer IS NULL OR bath_id=$3) AND ($4='' OR id=$4)`, args[2:]...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	sizes := map[string]int{}
	for rows.Next() {
		var d Department
		var n int
		if err = rows.Scan(&d.ID, &d.BathID, &d.Mode, &d.Archived, &d.Schedule, &n); err != nil {
			return nil, err
		}
		sizes[d.ID] = n
		if d.Archived || d.Mode != "session" {
			continue
		}
		for day := from; !day.After(to); day = day.AddDate(0, 0, 1) {
			if day.Before(dayStart(now)) {
				continue
			}
			for _, slot := range slotsFor(d.Schedule, day) {
				a, _ := minute(slot.Start)
				b, _ := minute(slot.End)
				start, end := day.Add(time.Duration(a)*time.Minute), day.Add(time.Duration(b)*time.Minute)
				if seen[key{d.ID, start.UnixMicro(), end.UnixMicro()}] {
					continue
				}
				if len(v.Sessions) >= 20000 {
					return nil, reportLimit()
				}
				v.Sessions = append(v.Sessions, sessionLine{Bath: int32(d.BathID), Department: d.ID, Mode: d.Mode, Start: start, End: end})
			}
		}
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	for i := range v.Sessions {
		v.Sessions[i].Capacity = sizes[v.Sessions[i].Department]
	}
	sort.Slice(v.Sessions, func(i, j int) bool {
		a, b := v.Sessions[i], v.Sessions[j]
		if !a.Start.Equal(b.Start) {
			return a.Start.Before(b.Start)
		}
		if a.Department != b.Department {
			return a.Department < b.Department
		}
		return a.End.Before(b.End)
	})
	return v, nil
}
