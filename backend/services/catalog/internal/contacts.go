package catalog

import (
	"net/mail"
	"regexp"
	"strings"

	"banya.local/backend/internal/platform"
)

type Contact struct {
	Label string `json:"label"`
	Phone string `json:"phone,omitempty"`
	Email string `json:"email,omitempty"`
}

var contactPhone = regexp.MustCompile(`^\+?[0-9][0-9 ()-]{4,30}[0-9]$`)

func validateContacts(items []Contact) error {
	if len(items) > 20 {
		return platform.Bad("Максимум 20 контактов")
	}
	for i := range items {
		c := &items[i]
		c.Label = strings.TrimSpace(c.Label)
		c.Phone = strings.TrimSpace(c.Phone)
		c.Email = strings.TrimSpace(c.Email)
		if !platform.SafeText(c.Label, 1, 100, false) || c.Phone == "" && c.Email == "" {
			return platform.Bad("Укажите название контакта и телефон или почту")
		}
		if c.Phone != "" {
			n := len(strings.Map(func(r rune) rune {
				if r >= '0' && r <= '9' {
					return r
				}
				return -1
			}, c.Phone))
			if !contactPhone.MatchString(c.Phone) || n < 6 || n > 15 {
				return platform.Bad("Некорректный контактный телефон")
			}
		}
		if c.Email != "" {
			a, err := mail.ParseAddress(c.Email)
			if err != nil || a.Address != c.Email || !platform.SafeText(c.Email, 3, 254, false) {
				return platform.Bad("Некорректный контактный адрес почты")
			}
		}
	}
	return nil
}
