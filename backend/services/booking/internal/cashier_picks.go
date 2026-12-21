package booking

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type cashPick struct {
	ID         string    `json:"id"`
	ServerTime time.Time `json:"server_time"`
	ExpiresAt  time.Time `json:"expires_at"`
}

func pickExpired() error {
	return platform.Conflict("pick_expired", "Временный резерв истёк или изменился. Выберите места заново")
}

// The department row is locked before replacing a selection or converting it
// into an order. A failed availability or pricing check rolls back the deletion.
func consumePick(ctx context.Context, tx pgx.Tx, id, dep string, sel *Selection) (time.Time, error) {
	var expiry, start, end time.Time
	var resources []string
	err := tx.QueryRow(ctx, `DELETE FROM cashier_picks WHERE move_order IS NULL AND id=$1 AND actor_id=$2 AND department_id=$3 AND expires_at>clock_timestamp()
 RETURNING expires_at, starts_at,ends_at,resource_ids`, id, platform.CurrentAdmin(ctx).ID, dep).Scan(&expiry, &start, &end, &resources)
	if errors.Is(err, pgx.ErrNoRows) {
		return expiry, pickExpired()
	}
	if err == nil && sel != nil && (!sel.StartsAt.Equal(start) || !sel.EndsAt.Equal(end) || !slices.Equal(sel.ResourceIDs, resources)) {
		return expiry, pickExpired()
	}
	return expiry, err
}

func (s *Service) selectCashSeats(w http.ResponseWriter, r *http.Request) {
	var in struct {
		DepartmentID string    `json:"department_id" validate:"required,max=80"`
		Previous     string    `json:"previous_id,omitempty" validate:"omitempty,uuid"`
		Resources    []string  `json:"resource_ids" validate:"required,max=100,unique,dive,required,max=100"`
		Start        time.Time `json:"starts_at,omitempty"`
		End          time.Time `json:"ends_at,omitempty"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	if err := checkDepartmentBath(ctx, s.DB, in.DepartmentID); err != nil {
		platform.Fail(w, err)
		return
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	a := platform.CurrentAdmin(ctx)
	op, err := platform.LoadOperation(r, tx, "cashier:pick:"+a.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	d, err := department(ctx, tx, in.DepartmentID, true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if !a.CanAccessBath(int32(d.BathID)) {
		platform.Fail(w, platform.Err(404, "not_found", "Отделение не найдено"))
		return
	}
	var deadline *time.Time
	if in.Previous != "" {
		expiry, e := consumePick(ctx, tx, in.Previous, d.ID, nil)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		deadline = &expiry
	}
	if len(in.Resources) == 0 {
		if deadline == nil {
			platform.Fail(w, platform.Bad("Укажите снимаемый резерв"))
			return
		}
		op.Commit(w, r, 200, map[string]bool{"released": true})
		return
	}
	// No buyer or guest data is stored. Each selected seat counts as one
	// visitor until the order is submitted with the actual group composition.
	sel := Selection{DepartmentID: d.ID, ResourceIDs: in.Resources, StartsAt: in.Start.UTC(), EndsAt: in.End.UTC(), Guests: []Guest{{Age: 30, Count: len(in.Resources)}}}
	if _, err = staffBookingQuote(ctx, tx, d, sel); err == nil {
		err = s.requireAvailable(ctx, tx, d, sel)
	}
	pick := cashPick{ID: uuid.NewString()}
	if err == nil {
		err = checkCapacity(ctx, tx, d, pick.ID, sel)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	err = tx.QueryRow(ctx, `WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS t)
 INSERT INTO cashier_picks(id,actor_id,department_id,resource_ids,starts_at,ends_at,busy_until,expires_at)
 SELECT $1,$2,$3,$4,$5,$6,$7,least($5::timestamptz,t+$8::int*interval '1 minute',$9::timestamptz)
 FROM moment WHERE least($5::timestamptz,$9::timestamptz)>t
 RETURNING expires_at,clock_timestamp()`, pick.ID, a.ID, d.ID, in.Resources, sel.StartsAt, sel.EndsAt, spanEnd(d, sel), d.CashHoldMinutes, deadline).Scan(&pick.ExpiresAt, &pick.ServerTime)
	if errors.Is(err, pgx.ErrNoRows) {
		err = pickExpired()
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 200, pick)
}
