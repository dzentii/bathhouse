package payment

import (
	"net/http"
	"strconv"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

type issue struct {
	ID       string     `json:"payment_id"`
	Order    string     `json:"order_id"`
	Bath     int        `json:"bath_id"`
	Provider string     `json:"provider"`
	Kind     string     `json:"issue"`
	Amount   int64      `json:"amount_kopecks"`
	Target   int64      `json:"refund_target_kopecks"`
	Refunded int64      `json:"bank_refunded_kopecks"`
	Created  time.Time  `json:"created_at"`
	Next     *time.Time `json:"next_check_at"`
	Last     string     `json:"last_result"`
}

func (s *Service) reconciliation(w http.ResponseWriter, r *http.Request) {
	actor := platform.CurrentAdmin(r.Context())
	var scope []int32
	if actor.RestrictedBaths() {
		scope = actor.BathIDs
	}
	if raw := r.URL.Query().Get("bath_id"); raw != "" {
		id, err := strconv.ParseInt(raw, 10, 32)
		if err != nil || id < 1 {
			platform.Fail(w, platform.Bad("Некорректная баня"))
			return
		}
		if !actor.CanAccessBath(int32(id)) {
			platform.Fail(w, platform.Err(404, "not_found", "Баня не найдена"))
			return
		}
		scope = []int32{int32(id)}
	}
	limit, offset, err := platform.Page(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	rows, err := s.DB.Query(r.Context(), `WITH issues AS (
 SELECT a.id::text payment_id,a.order_id::text,a.bath_id,a.provider,
 CASE
 WHEN b.result='blocked' THEN 'configuration'
 WHEN b.result IN ('mismatch','review','clock_skew') THEN 'status_mismatch'
 WHEN a.refund_target>a.bank_refunded THEN 'refund_pending'
 WHEN a.outcome<>'unknown' AND a.updated_at<now()-interval '1 minute' THEN 'booking_pending'
 WHEN a.outcome<>'unknown' THEN NULL
 WHEN a.bank_id IS NULL AND (a.register_started OR b.result='uncertain' OR a.created_at<now()-interval '1 minute') THEN 'registration_pending'
 WHEN a.deadline<=now() THEN 'expired_unconfirmed'
 WHEN a.bank_id IS NOT NULL AND a.form_url IS NULL THEN 'missing_link'
 WHEN b.result='unavailable' OR a.next_check<now()-interval '1 minute' THEN 'gateway_unavailable'
 END kind,a.amount_kopecks,a.refund_target,a.bank_refunded,a.created_at,a.next_check,coalesce(b.result,'') last_result
 FROM attempts a LEFT JOIN LATERAL (
 SELECT result FROM bank_operations WHERE attempt_id=a.id ORDER BY created_at DESC,id DESC LIMIT 1
 ) b ON true
 WHERE a.provider<>'mock' AND (a.status='pending' OR a.refund_target>a.bank_refunded)
 AND ($1::integer[] IS NULL OR a.bath_id=ANY($1)))
 SELECT * FROM issues WHERE kind IS NOT NULL ORDER BY created_at,payment_id LIMIT $2 OFFSET $3`, scope, limit, offset)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[issue])
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "limit": limit, "offset": offset})
}
