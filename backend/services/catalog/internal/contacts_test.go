package catalog

import (
	"github.com/stretchr/testify/require"
	"testing"
)

func TestContactValidation(t *testing.T) {
	for _, c := range []Contact{
		{Label: "Касса"}, {Phone: "+79000000000"}, {Label: "Касса", Email: "bad"}, {Label: "Касса", Phone: "8----1"},
	} {
		require.Error(t, validateContacts([]Contact{c}))
	}
	require.NoError(t, validateContacts([]Contact{{Label: "Стойка", Phone: "+7 (900) 000-00-01"}, {Label: "Приёмная", Email: "test@example.com"}}))
	require.Error(t, validateContacts(make([]Contact, 21)))
}
