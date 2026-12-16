package booking

import (
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// Uses a fresh, disposable migrated Booking database, separate from functional fixtures.
func TestHistoryScale(t *testing.T) {
	if os.Getenv("BANYA_HISTORY_SCALE") != "1" {
		t.Skip("requires a fresh synthetic history database")
	}
	s, tr := auditService(t)
	ctx := t.Context()
	dep := "b1-male-general"
	seed, _ := auditCreate(t, s, auditSelection(t, s, dep))
	today := dayStart(time.Now())
	result, err := s.DB.Exec(ctx, `WITH seats AS (
 SELECT id FROM resources WHERE department_id=$2 AND active ORDER BY id LIMIT 10
 ), data AS (
 SELECT r.id AS seat, $3::timestamptz - n*interval '24 hours' + interval '10 hours' AS start_at
 FROM seats r CROSS JOIN generate_series(1,3000) n
 ), inserted AS (
 INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,amount_kopecks,starts_at,ends_at,created_at,confirmed_at,ticket_hash,ticket_expires_at)
 SELECT gen_random_uuid(),department_id,'confirmed','',gen_random_uuid()::text,'',jsonb_set(selection,'{resource_ids}',jsonb_build_array(seat)),buyer,quote,amount_kopecks,start_at,start_at+interval '1 hour',start_at-interval '2 hours',start_at-interval '1 hour',gen_random_uuid()::text,start_at+interval '1 day'
 FROM orders CROSS JOIN data WHERE id=$1 RETURNING id,starts_at,ends_at,selection
 ) INSERT INTO allocations(order_id,resource_id,span) SELECT id,selection->'resource_ids'->>0,tstzrange(starts_at,ends_at,'[)') FROM inserted`, seed.ID, dep, today)
	require.NoError(t, err)
	require.EqualValues(t, 30000, result.RowsAffected())
	_, err = s.DB.Exec(ctx, "ANALYZE orders; ANALYZE allocations")
	require.NoError(t, err)
	for _, m := range []string{"calendar", "report"} {
		var start time.Time
		var count int64
		for i := range 5 {
			if i == 1 {
				start = time.Now()
				count = tr.n.Load()
			}
			if m == "calendar" {
				path := fmt.Sprintf("/api/v1/departments/%s/availability-calendar?from=%s&to=%s", dep, today.Format(time.DateOnly), today.AddDate(0, 0, 30).Format(time.DateOnly))
				w := auditRequest(s, "GET", path, "", "", nil)
				require.Equal(t, 200, w.Code)
			} else {
				report, err := s.calculatePeriod(ctx, today.AddDate(0, 0, -14), today.AddDate(0, 0, -1), reportFilters{})
				require.NoError(t, err)
				require.EqualValues(t, 140, report.Totals.ConfirmedWeb)
				require.EqualValues(t, 140*3600, report.Totals.ConfirmedResourceSeconds)
				require.Len(t, report.Days, 14)
				for _, day := range report.Days {
					require.EqualValues(t, 10, day.Totals.ConfirmedWeb)
				}
			}
		}
		t.Logf("%s mean %s, queries %d", m, time.Since(start)/4, (tr.n.Load()-count)/4)
	}
}

func TestRegressionReportMidnight(t *testing.T) {
	s, _ := auditService(t)
	ctx := t.Context()
	dep := "b1-male-general"
	seed, _ := auditCreate(t, s, auditSelection(t, s, dep))
	midnight := dayStart(time.Now()).AddDate(0, 0, -80)
	tx, err := s.DB.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, `UPDATE orders SET status='confirmed',starts_at=$2::timestamptz-interval '15 minutes',ends_at=$2::timestamptz+interval '45 minutes',confirmed_at=$2::timestamptz-interval '1 hour',ticket_hash=gen_random_uuid()::text,ticket_expires_at=$2::timestamptz+interval '1 day' WHERE id=$1`, seed.ID, midnight)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `INSERT INTO allocations(order_id,resource_id,span)
 SELECT id,selection->'resource_ids'->>0,tstzrange(starts_at,ends_at+interval '30 minutes','[)') FROM orders WHERE id=$1`, seed.ID)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `INSERT INTO resource_blocks(id,department_id,resource_ids,starts_at,ends_at,reason)
 SELECT gen_random_uuid(),department_id,ARRAY[selection->'resource_ids'->>0],ends_at,ends_at+interval '1 hour','test' FROM orders WHERE id=$1`, seed.ID)
	require.NoError(t, err)
	f := reportFilters{departmentID: dep}
	days, err := loadReportDays(ctx, tx, midnight.AddDate(0, 0, -1), midnight.AddDate(0, 0, 1), f)
	require.NoError(t, err)
	require.Len(t, days, 3)
	require.Equal(t, dailyMetrics{ConfirmedWeb: 1, TestPaidKopecks: seed.Amount, ConfirmedResourceSeconds: 900}, days[0].totals)
	require.Equal(t, dailyMetrics{ConfirmedResourceSeconds: 2700, BlockedResourceSeconds: 3600}, days[1].totals)
	require.Equal(t, dailyMetrics{}, days[2].totals)
	for _, day := range days {
		deps, totals, err := loadDailyReport(ctx, tx, day.date, f)
		require.NoError(t, err)
		require.Equal(t, totals, day.totals)
		require.Equal(t, deps, day.departments)
	}
}
