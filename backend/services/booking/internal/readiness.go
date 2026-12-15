package booking

import (
	"context"
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

// Check configuration independently of current bookings and the sales switch.
// The probe uses one adult and the minimum duration for a sauna.
func (s *Service) readiness(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	tx, err := s.DB.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	d, err := department(ctx, tx, chi.URLParam(r, "departmentID"), false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	seats, err := resources(ctx, tx, d.ID)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	result, err := inspectReadiness(ctx, d, seats, nil)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, result)
}

type readinessReport struct {
	Ready     bool       `json:"ready"`
	Enabled   bool       `json:"sales_enabled"`
	Issues    []string   `json:"issues"`
	Resources int        `json:"active_resources"`
	Checked   int        `json:"checked_intervals"`
	Priced    int        `json:"priced_intervals"`
	Missing   *time.Time `json:"first_unpriced_at"`
}

func inspectReadiness(ctx context.Context, d Department, seats []Resource, onPriced func(Selection)) (readinessReport, error) {
	issues := []string{}
	if d.Archived {
		issues = append(issues, "archived")
	}
	enabled := salesEnabled(d, d.ServerTime) && !d.Archived
	d.Archived = false
	if len(seats) == 0 {
		issues = append(issues, "no_resources")
	}
	if d.Mode == "sauna" && len(seats) > 1 {
		issues = append(issues, "multiple_sauna_resources")
	}
	if ValidateSchedule(d.Schedule) != nil {
		issues = append(issues, "invalid_schedule")
	}
	if ValidateTariffs(d.Tariffs, d.Mode) != nil {
		issues = append(issues, "invalid_tariffs")
	}
	count, priced := 0, 0
	var firstMissing *time.Time
	if len(seats) > 0 {
		for n := 0; n <= 7; n++ {
			day := dayStart(d.ServerTime).AddDate(0, 0, n)
			err := scheduledCandidates(ctx, d, day, d.MinDurationMinutes, d.ServerTime, seats[0].ID, func(sel Selection, _ string) {
				count++
				if sellable(d, sel) {
					priced++
					if onPriced != nil {
						onPriced(sel)
					}
				} else if firstMissing == nil {
					firstMissing = &sel.StartsAt
				}
			})
			if err != nil {
				return readinessReport{}, err
			}
		}
		if count == 0 {
			issues = append(issues, "no_upcoming_sessions")
		}
		if count != priced {
			issues = append(issues, "missing_price")
		}
	}
	return readinessReport{len(issues) == 0, enabled, issues, len(seats), count, priced, firstMissing}, nil
}
