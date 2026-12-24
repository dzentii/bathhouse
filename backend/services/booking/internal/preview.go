package booking

import (
	"context"
	"github.com/jackc/pgx/v5"
	"net/http"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
)

func (s *Service) previewSchedule(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Schedule Schedule `json:"schedule" validate:"required"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	if err := ValidateSchedule(in.Schedule); err != nil {
		platform.Fail(w, err)
		return
	}
	tx, err := s.DB.Begin(r.Context())
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	op, err := platform.LoadOperation(r, tx, "admin:"+platform.CurrentAdmin(r.Context()).ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	d, err := department(r.Context(), tx, chi.URLParam(r, "departmentID"), true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	d.Schedule = in.Schedule
	check, err := reviewOrders(r.Context(), tx, d)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	conflictCount, conflicts := check.Conflicts, check.Sample
	op.Commit(w, r, 200, map[string]any{"can_publish": conflictCount == 0, "current_version": d.ScheduleVersion, "conflicts": conflicts, "conflict_count": conflictCount, "conflicts_truncated": conflictCount > len(conflicts), "schedule": in.Schedule})
}
func (s *Service) previewTariffs(w http.ResponseWriter, r *http.Request) {
	var in struct {
		AgeSchedule *[]AgeChange `json:"age_schedule" validate:"omitempty,max=32,dive"`
		Tariffs     Tariffs      `json:"tariffs" validate:"required"`
		Selection   *Selection   `json:"selection"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	tx, err := s.DB.Begin(r.Context())
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	op, err := platform.LoadOperation(r, tx, "admin:"+platform.CurrentAdmin(r.Context()).ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	d, err := department(r.Context(), tx, chi.URLParam(r, "departmentID"), true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if err = ValidateTariffs(in.Tariffs, d.Mode); err != nil {
		platform.Fail(w, err)
		return
	}
	candidate := d
	if in.AgeSchedule != nil {
		if d.Mode != "session" {
			platform.Fail(w, platform.Bad("Возрастное расписание только для сеансов"))
			return
		}
		if err = validateAgeSchedule(*in.AgeSchedule, d.ServerTime); err != nil {
			platform.Fail(w, err)
			return
		}
		candidate.AdmissionPolicy = d.rulesAt(d.ServerTime)
		candidate.AgeSchedule = *in.AgeSchedule
	}
	result := map[string]any{"policy_version": d.PolicyVersion, "can_publish": true, "current_version": d.TariffVersion, "tariffs": in.Tariffs, "held_prices_unchanged": true}
	if in.Selection != nil {
		if in.Selection.DepartmentID != d.ID {
			platform.Fail(w, platform.Bad("Выбор относится к другому отделению"))
			return
		}
		now, err := nowDB(r.Context(), tx)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		d.Archived = false
		old, oldErr := buildQuote(r.Context(), tx, d, *in.Selection, now)
		if oldErr == nil {
			result["current_quote"] = old
		}
		candidate.Archived = false
		candidate.Tariffs = in.Tariffs
		if d.Mode == "session" {
			rules := candidate.rulesAt(in.Selection.StartsAt).AgePolicy
			counts := rules.count(in.Selection.Guests)
			result["proposed_age_policy"] = rules
			result["required_seats"] = counts.full
			if oldErr == nil && (counts.full != len(in.Selection.ResourceIDs) || !rules.accompanied(counts)) {
				result["selection_compatible"] = false
				op.Commit(w, r, 200, result)
				return
			}
			result["selection_compatible"] = true
		}
		proposed, err := buildQuote(r.Context(), tx, candidate, *in.Selection, now)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		result["proposed_quote"] = proposed
		if oldErr == nil {
			result["price_difference_kopecks"] = proposed.Amount - old.Amount
		}
	}
	op.Commit(w, r, 200, result)
}

type scheduleReview struct {
	Active    int                 `json:"active_orders"`
	Conflicts int                 `json:"conflict_count"`
	Sample    []map[string]string `json:"conflicts"`
}

// Confirmed orders keep their status after a full refund. Only outstanding
// admissions or valid holds constrain future schedules.
func reviewOrders(ctx context.Context, tx pgx.Tx, d Department) (scheduleReview, error) {
	check := scheduleReview{Sample: []map[string]string{}}
	rows, err := tx.Query(ctx, `SELECT order_number::text,id::text,starts_at,ends_at,COALESCE(quote->>'gender','') FROM orders
 WHERE department_id=$1 AND ends_at>transaction_timestamp()
 AND (status='confirmed' AND (cardinality(returned_seats)=0 OR cardinality(returned_seats)<jsonb_array_length(quote->'resources'))
 OR status='held' AND expires_at>transaction_timestamp()) ORDER BY starts_at,id`, d.ID)
	if err != nil {
		return check, err
	}
	defer rows.Close()
	for rows.Next() {
		var number, id, original string
		var sel Selection
		if err = rows.Scan(&number, &id, &sel.StartsAt, &sel.EndsAt, &original); err != nil {
			return check, err
		}
		check.Active++
		if g, e := allowedSlot(d, sel); e != nil || g != original {
			check.Conflicts++
			if len(check.Sample) < 100 {
				check.Sample = append(check.Sample, map[string]string{"order_id": id, "order_number": number, "reason": "Изменение нарушает время или назначение действующего заказа"})
			}
		}
	}
	return check, rows.Err()
}
