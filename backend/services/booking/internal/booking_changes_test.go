package booking

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestPriceAdjustmentWindow(t *testing.T) {
	r := Tariff{ID: "weekday", ValidFrom: "2025-01-01", ValidUntil: "2030-01-01", StartMinute: 0, EndMinute: 1440, DurationMinutes: 60, DayTypes: []string{"weekday", "weekend", "holiday"}, Adult: 101, Child: 51}
	d := Department{Mode: "session", Tariffs: Tariffs{Rules: []Tariff{r}}}
	change := priceAdjustment{From: "2027-01-01", Until: "2027-01-10", BPS: 5000, Fields: []string{"adult"}}
	next, err := adjustPrices(d, change)
	require.NoError(t, err)
	require.Len(t, next.Rules, 3)
	require.Equal(t, r, d.Tariffs.Rules[0])
	d.Tariffs = next
	for day, want := range map[string]int64{"2026-12-31": 101, "2027-01-01": 152, "2027-01-09": 152, "2027-01-10": 101} {
		at, e := time.ParseInLocation(time.DateOnly, day, Location)
		require.NoError(t, e)
		price, e := tariffAt(d, at, 60)
		require.NoError(t, e)
		require.Equal(t, want, price.Adult)
		require.EqualValues(t, 51, price.Child)
	}
	change.BPS = -9999
	_, err = adjustPrices(d, change)
	require.Error(t, err)
	change.Fields = []string{"hourly"}
	_, err = adjustPrices(d, change)
	require.Error(t, err)
	r.DurationMinutes = 0
	r.Hourly = 100000000
	d.Mode = "sauna"
	d.Tariffs.Rules = []Tariff{r}
	change.BPS = 1
	_, err = adjustPrices(d, change)
	require.Error(t, err)
	change.BPS = -1000
	next, err = adjustPrices(d, change)
	require.NoError(t, err)
	require.EqualValues(t, 90000000, next.Rules[1].Hourly)
}
func TestCalendarOverrides(t *testing.T) {
	day := dayStart(time.Now())
	date := day.Format(time.DateOnly)
	week := map[string][]Slot{}
	sch := Schedule{Week: week, Exceptions: map[string][]Slot{}, Calendar: map[string]string{}}
	closed := []Slot{}
	special := editDates(sch, []calendarChange{{Date: date, Slots: &closed, Kind: "holiday"}})
	require.Empty(t, sch.Exceptions)
	require.Empty(t, sch.Calendar)
	require.Equal(t, "holiday", dayType(special, day))
	require.Contains(t, special.Exceptions, date)
	reset := editDates(special, []calendarChange{{Date: date, Reset: true, Kind: "default"}})
	require.Equal(t, sch, reset)
}

func TestSaunaCoverageInsideHoliday(t *testing.T) {
	day := time.Date(2027, 1, 1, 0, 0, 0, 0, Location)
	date := day.Format(time.DateOnly)
	slots := []Slot{{Start: "10:00", End: "12:00", Gender: "mixed"}}
	d := Department{Mode: "sauna", Schedule: editDates(Schedule{}, []calendarChange{{Date: date, Kind: "holiday", Slots: &slots}})}
	first := Tariff{ID: "first", ValidFrom: "2026-01-01", ValidUntil: "2030-01-01", DayTypes: []string{"holiday"}, StartMinute: 600, EndMinute: 660, Hourly: 10000}
	second := first
	second.ID, second.StartMinute, second.EndMinute, second.Hourly = "second", 661, 720, 15000
	d.Tariffs.Rules = []Tariff{first, second}
	require.True(t, unpricedDay(d, day))
	d.Tariffs.Rules[1].StartMinute = 660
	require.False(t, unpricedDay(d, day))
	d.Tariffs.Rules[1].DayTypes = []string{"weekday", "weekend"}
	require.True(t, unpricedDay(d, day))
}
