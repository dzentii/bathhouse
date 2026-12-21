package booking

import (
	"testing"
	"time"
)

func TestManualSaunaDeadline(t *testing.T) {
	day := time.Date(2026, 12, 30, 0, 0, 0, 0, Location)
	created := day.Add(22 * time.Hour).UTC()
	for _, tc := range []struct{ start, want time.Time }{
		{day.Add(23 * time.Hour), day.Add(23 * time.Hour)},
		{day.AddDate(0, 0, 6).Add(23 * time.Hour), day.AddDate(0, 0, 1)},
		{day.AddDate(0, 0, 7).Add(10 * time.Hour), day.AddDate(0, 0, 3)},
		{day.AddDate(0, 0, 12), day.AddDate(0, 0, 3)},
	} {
		if got := manualSaunaDeadline(created, tc.start.UTC()); !got.Equal(tc.want) {
			t.Errorf("start %v: got %v, want %v", tc.start, got, tc.want)
		}
	}
}
