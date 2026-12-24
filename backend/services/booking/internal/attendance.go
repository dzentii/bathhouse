package booking

import (
	"encoding/json"
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

// Count guests, not scans. Report and lookup share one statement snapshot.
// No-show and lateness apply only to scheduled visits, never walk-in sales.
const eligibleTicketSQL = `o.status='confirmed' AND o.ticket_hash IS NOT NULL AND (cardinality(o.returned_seats)=0 OR cardinality(o.returned_seats)<jsonb_array_length(o.quote->'resources')) AND ` + settledForEntry
const attendanceSQL = `(SELECT jsonb_build_object(
 'expected_guests',expected,'entered_guests',entered,'inside_guests',inside,
 'late_guests',late,'overdue_guests',CASE WHEN o.ends_at<=statement_timestamp() THEN inside ELSE 0 END,
 'no_show_guests',CASE WHEN o.quote->>'mode'<>'info' AND o.ends_at<=statement_timestamp() THEN greatest(0,expected-entered) ELSE 0 END)
 FROM (SELECT (` + activeGuestsSQL + `) AS expected) capacity,
 (SELECT coalesce(sum(n),0) entered,coalesce(sum(n) FILTER(WHERE exited_at IS NULL),0) inside,
 coalesce(sum(n) FILTER(WHERE entered_at>o.starts_at AND o.quote->>'mode'<>'info'),0) late
 FROM (SELECT v.entered_at,v.exited_at,` + visitGuestCount + ` AS n FROM ticket_visits v WHERE v.order_id=o.id) passes) totals)`

// An exact lookup never returns bearer tokens, prices, personal data or a
// credential that could be submitted to the admission endpoint.
func (s *Service) lookupTicket(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Order      string `json:"order_id" validate:"required"`
		Bath       int32  `json:"bath_id" validate:"min=1"`
		Department string `json:"department_id" validate:"required,max=80"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	missing := platform.Err(404, "not_found", "Билет не найден в выбранном отделении")
	if !orderNumber.MatchString(in.Order) || !platform.CurrentAdmin(ctx).CanAccessBath(in.Bath) {
		platform.Fail(w, missing)
		return
	}
	var start, end time.Time
	var counts json.RawMessage
	var number string
	id, err := s.resolveOrder(ctx, in.Order)
	if err != nil {
		platform.Fail(w, missing)
		return
	}
	err = s.DB.QueryRow(ctx, `SELECT o.order_number::text,o.starts_at,o.ends_at,`+attendanceSQL+`
 FROM orders o JOIN departments d ON d.id=o.department_id
 WHERE o.id=$1 AND d.bath_id=$2 AND d.id=$3 AND o.ticket_expires_at>statement_timestamp() AND `+eligibleTicketSQL, id, in.Bath, in.Department).Scan(&number, &start, &end, &counts)
	if err == pgx.ErrNoRows {
		err = missing
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"order_number": number, "order_id": id, "starts_at": start, "ends_at": end, "attendance": counts, "test_mode": true})
}
