package booking

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestGuardianGroups(t *testing.T) {
	s := Selection{Guests: []Guest{{7, 1}, {18, 2}, {8, 1}, {2, 1}}, Guardians: []int{2, 1, 1}}
	p := AgePolicy{ChildFrom: 3, FullFrom: 8, MaxMinors: 2}
	rate := Tariff{Adult: 10001, Child: 3500}
	groups, err := admissionGroups(s, p, rate)
	require.NoError(t, err)
	require.Equal(t, []AdmissionGroup{{1, []int{1, 3}, []int{8, 2}, 3, 20002}, {2, []int{2}, []int{7}, 2, 13501}}, groups)
	now := time.Now()
	o := Order{Status: "confirmed", BookingSource: "web", ServerTime: now, Amount: 33503, Selection: Selection{StartsAt: now.Add(time.Hour)}, Quote: Quote{Mode: "session", Groups: groups, Resources: []Resource{{}, {}, {}}}}
	for _, indices := range [][]int{{1}, {3}, {2, 3}} {
		_, err = refundFor(o, indices, now)
		require.Error(t, err)
	}
	preview, err := refundFor(o, []int{1, 3}, now)
	require.NoError(t, err)
	require.EqualValues(t, 20002, preview.Amount)
	require.True(t, canRefundUnused(o, []int{1}))
	o.Returned = []int{2}
	require.False(t, canRefundUnused(o, []int{1}))
	var svc Service
	ticket := Ticket{Visit: o.Quote, Returned: o.Returned}
	svc.addPasses(&ticket)
	require.Len(t, ticket.Passes, 1)
	require.Equal(t, 1, ticket.Passes[0].Index)
	for _, ids := range [][]int{{1, 2}, {3, 1, 2}, {1, 1, 1}} {
		s.Guardians = ids
		_, err = admissionGroups(s, p, rate)
		require.Error(t, err)
	}
	s.Guardians = nil
	groups, err = admissionGroups(s, p, rate)
	require.NoError(t, err)
	require.Equal(t, []int{7, 2}, groups[0].Ages)
}
