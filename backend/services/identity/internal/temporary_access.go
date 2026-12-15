package identity

import (
	"context"
	"encoding/json"
	"slices"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

type temporaryAccess struct {
	Baths []int32   `json:"bath_ids" validate:"required,min=1,max=100,unique,dive,gt=0"`
	From  time.Time `json:"starts_at" validate:"required"`
	Until time.Time `json:"ends_at" validate:"required"`
}

func (t *temporaryAccess) equal(other *temporaryAccess) bool {
	if t == nil || other == nil {
		return t == other
	}
	return t.From.Equal(other.From) && t.Until.Equal(other.Until) && slices.Equal(t.Baths, other.Baths)
}

// Computed for every authenticated request, including existing sessions.
// Keep NULL (all baths) distinct from an empty permanent scope.
const effectiveBaths = `CASE WHEN temporary_from<=statement_timestamp() AND statement_timestamp()<temporary_until
 THEN bath_ids || temporary_bath_ids ELSE bath_ids END`

func (s *Service) validateTemporary(ctx context.Context, tx pgx.Tx, e Employee, t *temporaryAccess) error {
	if !e.Active || e.Role == "owner" || e.BathIDs == nil || len(e.BathIDs)+len(t.Baths) > 100 {
		return platform.Bad("Нужен активный сотрудник с ограниченным доступом, всего до 100 бань")
	}
	for _, id := range t.Baths {
		if slices.Contains(e.BathIDs, id) {
			return platform.Bad("Баня уже назначена постоянно")
		}
	}
	t.From = t.From.UTC().Truncate(time.Microsecond)
	t.Until = t.Until.UTC().Truncate(time.Microsecond)
	var now time.Time
	if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
		return err
	}
	if !t.From.Before(t.Until) || !t.Until.After(now) {
		return platform.Bad("Укажите непустой период с окончанием в будущем")
	}
	raw, err := json.Marshal(t.Baths)
	if err != nil {
		return err
	}
	t.Baths, err = s.employeeBaths(ctx, raw, e.Role)
	return err
}
