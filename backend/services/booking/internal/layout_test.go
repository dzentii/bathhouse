package booking

import (
	"github.com/stretchr/testify/require"
	"testing"
)

func TestLayoutEdits(t *testing.T) {
	box := geometry{Width: 10, Height: 20}
	original := seatPlacement{ID: "first", Label: "1", geometry: box}
	published := []seatPlacement{original}
	plan := layout{Resources: []seatPlacement{original}}
	newSeat := seatPlacement{Label: "2", geometry: box}
	add := layoutPatch{Resources: []seatPlacement{newSeat}}
	require.Error(t, plan.apply(add, "sauna", published))
	require.NoError(t, plan.apply(add, "session", published))
	require.Error(t, plan.apply(add, "session", published))
	require.Error(t, plan.apply(layoutPatch{Remove: []string{"first"}}, "session", published))
	require.NoError(t, plan.apply(layoutPatch{Remove: []string{plan.Resources[1].ID}}, "session", published))
	require.Equal(t, published, plan.Resources)
	e := layoutElement{ID: "wall", Kind: "wall", geometry: box}
	for _, patch := range []layoutPatch{
		{Elements: []layoutElement{e, e}},
		{Elements: []layoutElement{{ID: "x", Kind: "unknown", geometry: box}}},
		{Resources: []seatPlacement{original, original}},
		{Resources: []seatPlacement{{ID: "unknown", geometry: box}}},
		{Resources: []seatPlacement{{ID: "first", geometry: geometry{Width: 1, Height: 1, Rotation: 360}}}},
	} {
		require.Error(t, plan.apply(patch, "session", published))
	}
}

func TestLayoutTemplateUsesDestinationIDs(t *testing.T) {
	box := geometry{X: 1, Y: 2, Width: 20, Height: 20}
	current := layout{Resources: []seatPlacement{{ID: "my-1", Label: "1", geometry: box}, {ID: "my-2", Label: "2", geometry: box}}}
	source := layout{Resources: []seatPlacement{{ID: "their-1", Label: "1", Row: "B", geometry: box}, {ID: "their-3", Label: "3", geometry: box}}}
	patch := templatePatch(current, source, true)
	require.NoError(t, current.apply(patch, "session", nil))
	require.Len(t, current.Resources, 3)
	require.Equal(t, "my-1", current.Resources[0].ID)
	require.Equal(t, "B", current.Resources[0].Row)
	require.Equal(t, "my-2", current.Resources[1].ID)
	require.NotEmpty(t, current.Resources[2].ID)
	require.NotEqual(t, "their-3", current.Resources[2].ID)
}

func TestLayoutNotesStayInHall(t *testing.T) {
	local := layout{Resources: []seatPlacement{{Label: "1", Comment: "local"}}}
	other := layout{Resources: []seatPlacement{{Label: "1", Comment: "archive"}, {Label: "2", Comment: "other"}}}
	patch := templatePatch(local, other, true)
	if patch.Resources[0].Comment != "local" || patch.Resources[1].Comment != "" {
		t.Fatal("comments crossed department boundary")
	}
	if templatePatch(local, other, false).Resources[0].Comment != "archive" {
		t.Fatal("lost archived note")
	}
}
