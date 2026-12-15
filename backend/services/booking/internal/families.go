package booking

import (
	"slices"

	"banya.local/backend/internal/platform"
)

// A group travels on its adult's QR. Indexes refer to the immutable quote
// resource order. The first N seats are adults, followed by seated minors.
type AdmissionGroup struct {
	Guardian int   `json:"guardian_seat"`
	Seats    []int `json:"seat_indices"`
	Ages     []int `json:"minor_ages,omitempty"`
	Guests   int   `json:"guests"`
	Amount   int64 `json:"amount_kopecks"`
}

func admissionGroups(s Selection, policy AgePolicy, rate Tariff) ([]AdmissionGroup, error) {
	c := policy.count(s.Guests)
	minors := c.total() - c.adults
	if s.Guardians != nil && (len(s.Guardians) != minors || minors == 0) {
		return nil, platform.Bad("Укажите по одному сопровождающему для каждого несовершеннолетнего")
	}
	if minors == 0 {
		return nil, nil
	}
	if c.adults < 1 || c.adults > 100 {
		return nil, platform.Bad("Проверьте число сопровождающих")
	}
	groups := make([]AdmissionGroup, c.adults)
	for i := range groups {
		groups[i] = AdmissionGroup{Guardian: i + 1, Seats: []int{i + 1}, Guests: 1, Amount: rate.Adult}
	}
	next, child := c.adults, 0
	for _, g := range s.Guests {
		if g.Age >= 18 {
			continue
		}
		for range g.Count {
			guardian := child%c.adults + 1
			if s.Guardians != nil {
				guardian = s.Guardians[child]
			}
			child++
			if guardian < 1 || guardian > c.adults {
				return nil, platform.Bad("Сопровождающему должно быть не менее 18 лет")
			}
			group := &groups[guardian-1]
			if policy.MaxMinors > 0 && len(group.Ages) >= policy.MaxMinors {
				return nil, platform.Bad("Превышен лимит детей у одного сопровождающего")
			}
			group.Ages = append(group.Ages, g.Age)
			group.Guests++
			switch {
			case g.Age >= policy.FullFrom:
				next++
				group.Seats = append(group.Seats, next)
				group.Amount += rate.Adult
			case g.Age >= policy.ChildFrom:
				group.Amount += rate.Child
			}
		}
	}
	return groups, nil
}

func familyRefund(groups []AdmissionGroup, indices []int) (int64, error) {
	var amount int64
	covered := 0
	for _, g := range groups {
		selected := slices.Contains(indices, g.Guardian)
		for _, seat := range g.Seats {
			if slices.Contains(indices, seat) != selected {
				return 0, platform.Conflict("family_group_required", "Выберите все места сопровождающего и закреплённых за ним детей")
			}
		}
		if selected {
			amount += g.Amount
			covered += len(g.Seats)
		}
	}
	if covered != len(indices) || amount <= 0 {
		return 0, platform.Conflict("group_review", "Проверьте состав семейного билета")
	}
	return amount, nil
}
