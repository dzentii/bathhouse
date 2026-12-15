package booking

import (
	"fmt"
	"time"

	"banya.local/backend/internal/platform"
)

type AgePolicy struct {
	MaxMinors int `json:"max_minors_per_adult" validate:"min=0,max=1000"`
	ChildFrom int `json:"child_from_age" validate:"omitempty,min=1,max=17"`
	FullFrom  int `json:"full_from_age" validate:"omitempty,min=2,max=18"`
}

func (a AgePolicy) effective() AgePolicy {
	if a == (AgePolicy{}) {
		return AgePolicy{ChildFrom: 3, FullFrom: 8}
	}
	return a
}
func (a AgePolicy) validate() error {
	if a.MaxMinors < 0 || a.MaxMinors > 1000 {
		return platform.Bad("Лимит несовершеннолетних на одного взрослого должен быть от 0 до 1000")
	}
	if a.ChildFrom < 1 || a.FullFrom > 18 || a.FullFrom <= a.ChildFrom {
		return platform.Bad("Возраст начала детского тарифа должен быть от 1 года и меньше возраста полного тарифа, не превышающего 18 лет")
	}
	return nil
}
func (a AgePolicy) labels() (string, string) {
	return fmt.Sprintf("Ребёнок %d–%d лет", a.ChildFrom, a.FullFrom-1), fmt.Sprintf("Ребёнок до %d лет", a.ChildFrom)
}

type guestCounts struct{ full, child, free, adults int }

func (a AgePolicy) count(guests []Guest) guestCounts {
	var c guestCounts
	for _, g := range guests {
		if g.Age >= 18 {
			c.adults += g.Count
		}
		switch {
		case g.Age >= a.FullFrom:
			c.full += g.Count
		case g.Age >= a.ChildFrom:
			c.child += g.Count
		default:
			c.free += g.Count
		}
	}
	return c
}
func (c guestCounts) total() int { return c.full + c.child + c.free }

// AgeChange applies to visits starting on or after From in the bath's timezone.
type AgeChange struct {
	From string `json:"valid_from"`
	AgePolicy
}

func validateAgeSchedule(changes []AgeChange, now time.Time) error {
	prev := dayStart(now)
	for _, change := range changes {
		date, err := time.ParseInLocation(time.DateOnly, change.From, Location)
		if err != nil || !date.After(prev) {
			return platform.Bad("Укажите будущие даты действия правил по возрастанию без повторов")
		}
		if err = change.AgePolicy.validate(); err != nil {
			return err
		}
		prev = date
	}
	return nil
}

// Project the rules without writing or relying on a midnight worker. A policy
// edit folds elapsed changes into the base and preserves all future entries.
func (p AdmissionPolicy) rulesAt(at time.Time) AdmissionPolicy {
	if len(p.AgeSchedule) == 0 {
		return p
	}
	date := at.In(Location).Format(time.DateOnly)
	for len(p.AgeSchedule) > 0 && p.AgeSchedule[0].From <= date {
		p.AgePolicy = p.AgeSchedule[0].AgePolicy
		p.AgeSchedule = p.AgeSchedule[1:]
	}
	return p
}
func (a AgePolicy) accompanied(c guestCounts) bool {
	return a.MaxMinors == 0 || c.total()-c.adults <= a.MaxMinors*c.adults
}
