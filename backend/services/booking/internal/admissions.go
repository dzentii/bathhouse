package booking

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
)

// Index zero is the existing whole-order pass. Positive indexes refer only
// to the immutable resource order in the paid quote, never the current map.
type SeatPass struct {
	Index    int    `json:"seat_index"`
	Resource string `json:"resource_id"`
	Label    string `json:"label"`
	Code     string `json:"verification_code"`
}

func (s *Service) seatCode(id string, index int) string {
	prefix := fmt.Sprintf("BAN2.%s.%d", id, index)
	return prefix + "." + capability(prefix, s.Config.TicketKey, "verify-seat")
}

func (s *Service) parsePass(code string) (string, int, bool) {
	p := strings.Split(code, ".")
	if len(p) < 3 || uuid.Validate(p[1]) != nil {
		return "", 0, false
	}
	if len(p) == 3 && platform.Equal(s.verificationCode(p[1]), code) {
		return p[1], 0, true
	}
	if len(p) == 4 {
		n, err := strconv.Atoi(p[2])
		if err == nil && n >= 1 && n <= 100 && platform.Equal(s.seatCode(p[1], n), code) {
			return p[1], n, true
		}
	}
	return "", 0, false
}

func (s *Service) addPasses(t *Ticket) {
	if t.Visit.Mode != "session" || len(t.Visit.Resources) < 2 {
		return
	}
	for i, r := range t.Visit.Resources {
		if slices.Contains(t.Returned, i+1) {
			continue
		}
		t.Passes = append(t.Passes, SeatPass{i + 1, r.ID, r.Label, s.seatCode(t.OrderID, i+1)})
	}
}

func passState(now, opens, end time.Time, entered, exited, other bool) string {
	switch {
	case other:
		return "other_pass_used"
	case exited:
		return "exited"
	case entered:
		return "inside"
	case now.Before(opens):
		return "too_early"
	case !now.Before(end):
		return "ended"
	default:
		return "available"
	}
}
