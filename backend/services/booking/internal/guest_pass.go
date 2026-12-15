package booking

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// A guest receives a copy of one existing admission, never an additional admission.
// Ticket reissue invalidates all copies without storing bearer credentials.
func (s *Service) guestToken(ref passRef) string {
	prefix := fmt.Sprintf("%s.%d.%d", ref.id, ref.index, ref.generation)
	return prefix + "." + capability(prefix, s.Config.TicketKey, "guest-pass")
}

func (s *Service) parseGuest(token string) (passRef, bool) {
	if len(token) > 128 {
		return passRef{}, false
	}
	parts := strings.Split(token, ".")
	if len(parts) != 4 || uuid.Validate(parts[0]) != nil {
		return passRef{}, false
	}
	i, e := strconv.Atoi(parts[1])
	g, err := strconv.ParseInt(parts[2], 10, 32)
	if e != nil || err != nil || g < 0 || i < 0 || i > 100 {
		return passRef{}, false
	}
	ref := passRef{parts[0], i, int(g)}
	return ref, platform.Equal(token, s.guestToken(ref))
}

type guestView struct {
	Bath       string    `json:"bath_name"`
	Address    string    `json:"bath_address"`
	Department string    `json:"department_name"`
	Start      time.Time `json:"starts_at"`
	End        time.Time `json:"ends_at"`
	Opens      time.Time `json:"entry_opens_at"`
	Index      int       `json:"seat_index"`
	Labels     []string  `json:"labels"`
	Guests     int       `json:"guests"`
	Code       string    `json:"verification_code"`
	Manual     string    `json:"manual_code"`
	Inside     bool      `json:"inside"`
	Test       bool      `json:"test_mode"`
	Warning    string    `json:"warning"`
}

func guestSeats(q Quote, i int) ([]string, int) {
	if len(q.Resources) == 0 || i < 0 || i > len(q.Resources) {
		return nil, 0
	}
	if q.Mode != "session" || len(q.Resources) == 1 {
		if i != 0 {
			return nil, 0
		}
		n := 0
		for _, g := range q.Guests {
			n += g.Count
		}
		return []string{q.Resources[0].Label}, n
	}
	if i == 0 {
		return nil, 0
	}
	if len(q.Groups) == 0 {
		return []string{q.Resources[i-1].Label}, 1
	}
	if i > len(q.Groups) || q.Groups[i-1].Guardian != i {
		return nil, 0
	}
	group := q.Groups[i-1]
	labels := make([]string, 0, len(group.Seats))
	for _, seat := range group.Seats {
		if seat < 1 || seat > len(q.Resources) {
			return nil, 0
		}
		labels = append(labels, q.Resources[seat-1].Label)
	}
	return labels, group.Guests
}

func (s *Service) readGuest(ctx context.Context, ref passRef) (guestView, bool, error) {
	var v guestView
	var q Quote
	var returned []int
	// A group scan consumes every individual pass. Retain the same code for
	// an open visit even after the scheduled end so the holder can exit.
	err := s.DB.QueryRow(ctx, `SELECT o.quote,o.returned_seats,o.starts_at,o.ends_at,
 o.starts_at-d.entry_lead_minutes*interval '1 minute',t.order_id IS NOT NULL
 FROM orders o JOIN departments d ON d.id=o.department_id
 LEFT JOIN ticket_visits t ON t.order_id=o.id AND t.seat_index=$3
 WHERE o.id=$1 AND o.ticket_hash=$2 AND o.booking_source='web' AND o.status='confirmed'
 AND o.ticket_expires_at>statement_timestamp() AND `+ledgerMatches+`
 AND (o.ends_at>statement_timestamp() OR t.order_id IS NOT NULL) AND t.exited_at IS NULL
 AND NOT EXISTS(SELECT FROM ticket_visits WHERE order_id=o.id AND (seat_index=0)<>($3::int=0))`,
		ref.id, platform.Hash(s.ticketToken(ref.id, ref.generation)), ref.index).Scan(&q, &returned, &v.Start, &v.End, &v.Opens, &v.Inside)
	if err == pgx.ErrNoRows {
		return v, false, nil
	}
	if err != nil {
		return v, false, err
	}
	if !v.Inside && (slices.Contains(returned, ref.index) || ref.index == 0 && len(returned) > 0) {
		return v, false, nil
	}
	v.Labels, v.Guests = guestSeats(q, ref.index)
	if len(v.Labels) == 0 || v.Guests < 1 {
		return v, false, nil
	}
	v.Bath, v.Address, v.Department = q.BathName, q.BathAddress, q.DepartmentName
	v.Index, v.Test, v.Warning = ref.index, true, ticketWarning
	v.Code = s.passCode(ref.id, ref.index, ref.generation)
	v.Manual = s.manualCode(ref.id, ref.index, ref.generation)
	return v, true, nil
}

func (s *Service) sharePass(w http.ResponseWriter, r *http.Request) {
	index, err := strconv.Atoi(chi.URLParam(r, "seatIndex"))
	if err != nil || index < 0 || index > 100 {
		platform.Fail(w, platform.Bad("Укажите индекс пропуска от 0 до 100"))
		return
	}
	o, err := getOrder(r.Context(), s.DB, chi.URLParam(r, "orderID"), false)
	if err == nil {
		err = authorizeRequest(r.Context(), o, platform.Bearer(r))
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	ref := passRef{o.ID, index, o.Generation}
	v, ok, err := s.readGuest(r.Context(), ref)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if !ok || v.Inside {
		platform.Fail(w, platform.Conflict("guest_pass_unavailable", "Выберите действующий оплаченный веб-пропуск до входа"))
		return
	}
	platform.JSON(w, 200, map[string]string{"guest_token": s.guestToken(ref)})
}

func (s *Service) guestPass(w http.ResponseWriter, r *http.Request) {
	missing := platform.Err(404, "not_found", "Пропуск не найден")
	ref, valid := s.parseGuest(platform.Bearer(r))
	if !valid {
		platform.Fail(w, missing)
		return
	}
	v, ok, err := s.readGuest(r.Context(), ref)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if !ok {
		platform.Fail(w, missing)
		return
	}
	platform.JSON(w, 200, v)
}
