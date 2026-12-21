package identity

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestVisitorPhone(t *testing.T) {
	for _, v := range []string{"8 (999) 000-00-00", "+7 999 000 00 00", "79990000000"} {
		require.Equal(t, "+79990000000", canonicalVisitorPhone(v))
	}
	require.Equal(t, "+80000000000", canonicalVisitorPhone("+80000000000"))
	require.False(t, phoneFormat.MatchString(canonicalVisitorPhone("8abc9990000000")))
}
