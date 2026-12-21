package integration

import (
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// Prices in the demo catalogue are editable. Run this only against an
// installation with the initial tariffs, age policy and weekly schedule.
func TestSeedTariffs(t *testing.T) {
	if os.Getenv("BANYA_TEST_SEED_TARIFFS") != "1" {
		t.Skip("requires unchanged demo tariffs")
	}
	s := newSuite(t)
	zone, err := time.LoadLocation("Asia/Yekaterinburg")
	require.NoError(t, err)
	now := s.now.In(zone)
	run := func(dep string, day time.Weekday, h, m, dur, n, expect int) {
		t.Helper()
		sel := s.find("b1-"+dep, 1)
		date := now.AddDate(0, 0, 1)
		for date.Weekday() != day {
			date = date.AddDate(0, 0, 1)
		}
		sel.StartsAt = time.Date(date.Year(), date.Month(), date.Day(), h, m, 0, 0, zone)
		sel.EndsAt = sel.StartsAt.Add(time.Duration(dur) * time.Minute)
		if n == 2 {
			sel.Guests = []map[string]any{{"age": 30, "count": 1}, {"age": 7, "count": 1}}
		} else {
			sel.Guests[0]["count"] = n
		}
		var q struct {
			Amount int64 `json:"amount_kopecks"`
			Lines  []struct {
				Rate int64 `json:"rate_kopecks"`
			} `json:"lines"`
		}
		s.call("POST", "/api/v1/quotes", "", "", sel, 200, &q)
		require.EqualValues(t, expect*100, q.Amount, "%s %s %02d:%02d, %d guests", dep, day, h, m, n)
		if n == 2 {
			adult := map[int]int{540: 320, 750: 450, 940: 630, 1020: 690}[expect]
			require.Len(t, q.Lines, 2)
			require.EqualValues(t, adult*100, q.Lines[0].Rate)
			require.EqualValues(t, (expect-adult)*100, q.Lines[1].Rate)
		}
	}
	run("male-general", time.Wednesday, 9, 0, 90, 2, 540)
	run("male-general", time.Wednesday, 16, 20, 120, 2, 750)
	run("male-general", time.Friday, 9, 0, 120, 2, 750)
	run("male-general", time.Saturday, 9, 0, 120, 2, 750)
	run("male-kupel", time.Wednesday, 9, 20, 120, 2, 940)
	run("male-kupel", time.Wednesday, 16, 20, 120, 2, 1020)
	run("male-kupel", time.Saturday, 9, 20, 120, 2, 1020)
	for n := 5; n <= 6; n++ {
		run("sauna-floor-2", time.Wednesday, 15, 0, 60, n, 1200+(n-5)*240)
		run("sauna-floor-2", time.Wednesday, 16, 0, 60, n, 1600+(n-5)*320)
		run("sauna-floor-2", time.Wednesday, 15, 0, 120, n, 2800+(n-5)*560)
		run("sauna-floor-2", time.Saturday, 9, 0, 60, n, 1600+(n-5)*320)
		run("sauna-pool-1", time.Wednesday, 15, 0, 60, n, 1500+(n-5)*300)
		run("sauna-pool-1", time.Wednesday, 16, 0, 60, n, 1900+(n-5)*380)
		run("sauna-pool-1", time.Wednesday, 15, 0, 120, n, 3400+(n-5)*680)
		run("sauna-pool-1", time.Saturday, 9, 0, 60, n, 1900+(n-5)*380)
	}
}
