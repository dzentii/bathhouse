package booking

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestCalendarAndAdmissionBoundaries(t *testing.T) {
	now := local("2026-12-24 23:59")
	d := Department{Mode: "session", AdmissionPolicy: AdmissionPolicy{AdvanceDays: 7}}
	require.True(t, saleDay(d, local("2026-12-31 00:00"), now))
	require.False(t, saleDay(d, local("2027-01-01 00:00"), now))
	d.Mode = "sauna"
	require.False(t, saleDay(d, local("2027-01-31 00:00"), now))
	require.True(t, saleDay(d, local("2027-01-31 00:00"), now.Add(time.Minute)))
	end := now.Add(time.Hour)
	require.Equal(t, "available", passState(now, now, end, false, false, false))
	require.Equal(t, "ended", passState(end, now, end, false, false, false))
	require.Equal(t, "inside", passState(end, now, end, true, false, false))
}
func TestSeatCodeBinding(t *testing.T) {
	s := Service{}
	id := uuid.NewString()
	code := s.seatCode(id, 2)
	got, i, ok := s.parsePass(code)
	require.True(t, ok)
	require.Equal(t, id, got)
	require.Equal(t, 2, i)
	for _, bad := range []string{"", "BAN2." + id + ".1." + code[len(code)-64:], s.seatCode(id, 0), s.seatCode(id, 101), code + ".extra"} {
		_, _, ok = s.parsePass(bad)
		require.False(t, ok)
	}
}
func TestWalkTariffs(t *testing.T) {
	p := walkPolicy{Price: 35000, Duration: 60}
	guests := []Guest{{Age: 20, Count: 1}, {Age: 2, Count: 1}, {Age: 3, Count: 1}, {Age: 7, Count: 1}, {Age: 8, Count: 1}}
	_, n, total := walkPrice(p, guests)
	require.Equal(t, 5, n)
	require.EqualValues(t, 175000, total)
	price := int64(17000)
	p.Child = &price
	lines, n, total := walkPrice(p, guests)
	require.Len(t, lines, 3)
	require.Equal(t, 5, n)
	require.EqualValues(t, 104000, total)
	_, _, total = walkPrice(p, guests[1:])
	require.Zero(t, total)
}

func TestCounterReleaseBoundary(t *testing.T) {
	d := Department{AdmissionPolicy: AdmissionPolicy{CounterIDs: []string{"a"}, ReleaseBefore: 60}}
	start := local("2027-01-02 12:00")
	require.True(t, d.counterReserve(start, start.Add(-time.Hour-time.Second))["a"])
	require.Empty(t, d.counterReserve(start, start.Add(-time.Hour)))
}

func TestRefundRules(t *testing.T) {
	start := local("2027-01-02 18:00")
	o := Order{Status: "confirmed", BookingSource: "web", Selection: Selection{StartsAt: start}, Amount: 10000, Quote: Quote{Mode: "sauna", Resources: []Resource{{}}}}
	for _, tc := range []struct {
		lead     time.Duration
		withheld int64
	}{{12 * time.Hour, 0}, {12*time.Hour - time.Second, 1000}, {6 * time.Hour, 1000}, {4 * time.Hour, 1000}, {4*time.Hour - time.Second, 2500}, {2 * time.Hour, 2500}} {
		v, err := refundFor(o, nil, start.Add(-tc.lead))
		require.NoError(t, err)
		require.Equal(t, tc.withheld, v.Withheld)
		require.Equal(t, o.Amount, v.Amount+v.Withheld)
	}
	_, err := refundFor(o, nil, start)
	require.Error(t, err)
	requested := start.Add(-14 * time.Hour)
	o.CancellationRequested = &requested
	v, err := refundFor(o, nil, start.Add(-time.Hour))
	require.NoError(t, err)
	require.Zero(t, v.Withheld)
	o.Quote = Quote{Mode: "session", Resources: []Resource{{}, {}}, Guests: []Guest{{Age: 20, Count: 1}, {Age: 7, Count: 1}}}
	_, err = refundFor(o, []int{1}, requested)
	require.Error(t, err)
	_, err = refundFor(o, nil, requested)
	require.NoError(t, err)
}

func TestPublicationDates(t *testing.T) {
	now := local("2026-12-28 15:00")
	monday, err := publicationDate("next_monday", now, nil)
	require.NoError(t, err)
	require.True(t, monday.Equal(local("2027-01-04 00:00")))
	last := monday.Add(time.Minute)
	_, err = publicationDate("next_monday", now, &last)
	require.Error(t, err)
	first, err := publicationDate("first_free", now, &last)
	require.NoError(t, err)
	require.True(t, first.Equal(local("2027-01-05 00:00")))
}

func TestRefundAvailabilityFollowsVisits(t *testing.T) {
	o := Order{Status: "confirmed", BookingSource: "web", ServerTime: local("2027-01-02 12:00"), Selection: Selection{StartsAt: local("2027-01-02 13:00")}, Amount: 10000, Quote: Quote{Mode: "session", Resources: []Resource{{}, {}}, Guests: []Guest{{18, 2}}}}
	require.True(t, canRefundUnused(o, []int{1}))
	require.False(t, canRefundUnused(o, []int{0}))
	require.False(t, canRefundUnused(o, []int{1, 2}))
	o.Quote.Guests = []Guest{{18, 1}, {16, 1}}
	require.False(t, canRefundUnused(o, []int{1}))
	require.True(t, canRefundUnused(o, nil))
}
