package booking

import (
	"banya.local/backend/internal/platform"
	"fmt"
	"strings"
)

// A benefit is a fixed adult seat price for one session tariff. Only the
// requirement is stored, never personal document numbers or copies.
type Benefit struct {
	Name     string `json:"name"`
	Document string `json:"document"`
	Price    int64  `json:"price_kopecks"`
}

type BenefitSeat struct {
	Seat int    `json:"seat_index"`
	Name string `json:"name"`
}

func validateBenefits(r Tariff, mode string) error {
	if len(r.Benefits) > 12 || (len(r.Benefits) > 0 && mode != "session") {
		return platform.Bad("До 12 льгот на правило. Льготы доступны для сеансов с местами")
	}
	names := map[string]bool{}
	for _, b := range r.Benefits {
		key := strings.ToLower(b.Name)
		if !platform.SafeText(b.Name, 1, 60, false) || b.Name != strings.TrimSpace(b.Name) || names[key] {
			return platform.Bad("Укажите уникальные названия льгот до 60 символов без пробелов по краям")
		}
		names[key] = true
		if !platform.SafeText(b.Document, 1, 120, false) || b.Document != strings.TrimSpace(b.Document) {
			return platform.Bad("Укажите подтверждающий документ до 120 символов")
		}
		if b.Price <= 0 || b.Price >= r.Adult {
			return platform.Bad("Льготная цена должна быть положительной и ниже полного тарифа")
		}
	}
	return nil
}

func (q Quote) benefit(name string) (Benefit, bool) {
	for _, b := range q.Benefits {
		if b.Name == name {
			return b, true
		}
	}
	return Benefit{}, false
}

// Called only for a cashier hold or a transfer of an existing cashier sale.
// Seat numbers address the sorted resources in the quote, like refunds.
func applyBenefits(q *Quote, seats []BenefitSeat, previous *Quote) error {
	if len(seats) == 0 {
		return nil
	}
	if q.Mode != "session" || q.Ages == nil || len(q.Lines) == 0 || len(q.Applied) > 0 {
		return platform.Bad("Льготы доступны только для билетов на сеанс")
	}
	adults := q.Ages.count(q.Guests).adults
	base := q.Lines[0]
	if adults > len(q.Resources) || adults > base.Count || base.Rate <= 0 {
		return platform.Bad("Проверьте состав гостей")
	}
	if len(q.Groups) == 0 {
		for i := 1; i <= adults; i++ {
			q.Groups = append(q.Groups, AdmissionGroup{Guardian: i, Seats: []int{i}, Guests: 1, Amount: base.Rate})
		}
	}
	used := map[int]bool{}
	for _, s := range seats {
		b, ok := q.benefit(s.Name)
		if previous != nil {
			old, found := previous.benefit(s.Name)
			if !found || !ok || old.Document != b.Document {
				return platform.Conflict("benefit_changed", "На новом сеансе нет льготы с тем же основанием")
			}
		}
		if !ok || s.Seat < 1 || s.Seat > adults || s.Seat > len(q.Groups) || used[s.Seat] {
			return platform.Bad("Выберите одну действующую льготу на каждое льготное место взрослого")
		}
		used[s.Seat] = true
		delta := base.Rate - b.Price
		q.Amount -= delta
		q.Groups[s.Seat-1].Amount -= delta
		q.Lines[0].Count--
		q.Lines[0].Numerator -= base.Rate * 60
		label := fmt.Sprintf("%s · место %s", b.Name, q.Resources[s.Seat-1].Label)
		q.Lines = append(q.Lines, PriceLine{label, base.TariffID, 60, 1, b.Price, b.Price * 60, 60})
	}
	if q.Lines[0].Count == 0 {
		q.Lines = q.Lines[1:]
	}
	q.Applied = seats
	q.PriceHash = ""
	q.PriceHash = platform.Hash(string(bytesJSON(q)))
	return nil
}
