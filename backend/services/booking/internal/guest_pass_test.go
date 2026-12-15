package booking

import (
	"github.com/stretchr/testify/require"
	"strings"
	"testing"
)

func TestGuestScope(t *testing.T) {
	s := new(Service)
	r := passRef{"ffb8cb30-df1c-4c8f-a784-22efbe098215", 2, 4}
	token := s.guestToken(r)
	got, ok := s.parseGuest(token)
	require.True(t, ok && got == r)
	for _, bad := range []string{"", strings.Replace(token, ".2.", ".1.", 1), strings.Replace(token, ".4.", ".5.", 1), token + ".", s.ticketToken(r.id, 4), s.passCode(r.id, 2, 4)} {
		_, valid := s.parseGuest(bad)
		require.False(t, valid)
	}
	q := Quote{Mode: "session", Resources: []Resource{{Label: "A"}, {Label: "B"}, {Label: "C"}}, Groups: []AdmissionGroup{{Guardian: 1, Seats: []int{1, 3}, Guests: 3}, {Guardian: 2, Seats: []int{2}, Guests: 1}}}
	labels, n := guestSeats(q, 1)
	require.Equal(t, []string{"A", "C"}, labels)
	require.Equal(t, 3, n)
	for _, i := range []int{0, 3, 4} {
		_, n = guestSeats(q, i)
		require.Zero(t, n)
	}
	q = Quote{Mode: "sauna", Resources: []Resource{{Label: "S"}}, Guests: []Guest{{Count: 5}, {Count: 1}}}
	_, n = guestSeats(q, 0)
	require.Equal(t, 6, n)
	_, n = guestSeats(q, 1)
	require.Zero(t, n)
}
