package booking

import (
	"context"
	"log/slog"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

func changedSeats(old, next layout) []string {
	existing := map[string]seatPlacement{}
	for _, seat := range old.Resources {
		existing[seat.ID] = seat
	}
	ids := []string{}
	for _, seat := range next.Resources {
		if prev, ok := existing[seat.ID]; ok && seat != prev {
			ids = append(ids, seat.ID)
		}
	}
	return ids
}

func publicationDate(option string, now time.Time, last *time.Time) (time.Time, error) {
	today := dayStart(now)
	earliest := today.AddDate(0, 0, 1)
	if last != nil && last.After(earliest) {
		earliest = dayStart(*last)
		if last.After(earliest) {
			earliest = earliest.AddDate(0, 0, 1)
		}
	}
	switch option {
	case "first_free":
		return earliest, nil
	case "next_monday":
		days := 7 - (int(today.Weekday())+6)%7
		next := today.AddDate(0, 0, days)
		if !next.Before(earliest) {
			return next, nil
		}
	default:
		date, err := time.ParseInLocation(time.DateOnly, option, Location)
		if err != nil || !date.After(today) || date.After(today.AddDate(1, 0, 0)) {
			return time.Time{}, platform.Bad("Укажите будущую дату в течение года, first_free или next_monday")
		}
		if !date.Before(earliest) {
			return date, nil
		}
	}
	return time.Time{}, platform.Conflict("layout_date_conflict", "Места заняты. Ближайшая свободная дата "+earliest.Format(time.DateOnly))
}

func lastUse(ctx context.Context, tx pgx.Tx, id string, changed []string) (*time.Time, error) {
	var last *time.Time
	err := tx.QueryRow(ctx, `SELECT max(until_at) FROM (
 SELECT max(upper(span)) until_at FROM allocations WHERE resource_id=ANY($1) AND active
 UNION ALL SELECT max(busy_until) FROM cashier_picks WHERE department_id=$2 AND resource_ids && $1 AND expires_at>clock_timestamp()
 UNION ALL SELECT max(ends_at) FROM resource_blocks WHERE department_id=$2 AND active AND resource_ids && $1
 ) uses`, changed, id).Scan(&last)
	return last, err
}

func schedulePlan(ctx context.Context, tx pgx.Tx, d Department, live layout, draft *layoutDraft, option string) (time.Time, error) {
	if err := expireDepartment(ctx, tx, d.ID); err != nil {
		return time.Time{}, err
	}
	changed := changedSeats(live, draft.Plan)
	last, err := lastUse(ctx, tx, d.ID, changed)
	if err != nil {
		return time.Time{}, err
	}
	at, err := publicationDate(option, d.ServerTime, last)
	if err != nil {
		return at, err
	}
	actor := platform.CurrentAdmin(ctx)
	err = tx.QueryRow(ctx, "SELECT nextval('layout_revision')").Scan(&draft.Revision)
	if err == nil {
		_, err = tx.Exec(ctx, "UPDATE department_layouts SET draft=$2 WHERE department_id=$1", d.ID, draft)
	}
	if err == nil {
		_, err = tx.Exec(ctx, `INSERT INTO scheduled_layouts(department_id,revision,publish_at,changed_ids,actor_id,actor_name)
 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(department_id) DO UPDATE SET revision=$2,publish_at=$3,changed_ids=$4,actor_id=$5,actor_name=$6`, d.ID, draft.Revision, at, changed, actor.ID, actor.DisplayName)
	}
	return at, err
}

func (s *Service) publishDue(ctx context.Context, id string) error {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	d, err := department(ctx, tx, id, true)
	if err != nil {
		return err
	}
	if d.PublishAt == nil || d.ServerTime.Before(*d.PublishAt) {
		return nil
	}
	var actor platform.Admin
	var rev int64
	if err = tx.QueryRow(ctx, "SELECT actor_id::text,actor_name,revision FROM scheduled_layouts WHERE department_id=$1", id).Scan(&actor.ID, &actor.DisplayName, &rev); err != nil {
		return err
	}
	live, draft, err := loadLayout(ctx, tx, d, true)
	if err != nil {
		return err
	}
	if draft == nil || draft.Revision != rev || draft.Plan.Version != live.Version || d.Archived {
		err = audit(ctx, tx, actor, "layout.schedule_cancelled", id, rev, nil)
	} else {
		if err = expireDepartment(ctx, tx, id); err != nil {
			return err
		}
		last, err := lastUse(ctx, tx, id, d.PendingSeats)
		if err != nil {
			return err
		}
		if last != nil && last.After(d.ServerTime) {
			at, err := publicationDate("first_free", d.ServerTime, last)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, "UPDATE scheduled_layouts SET publish_at=$2 WHERE department_id=$1", id, at); err != nil {
				return err
			}
			if err = audit(ctx, tx, actor, "layout.postponed", id, d.PublishAt, at); err != nil {
				return err
			}
			if err = tx.Commit(ctx); err == nil {
				s.invalidate(ctx, id)
			}
			return err
		}
		if err = archiveLayout(ctx, tx, d, live); err != nil {
			return err
		}
		if err = commitLayout(ctx, tx, d, live, draft.Plan); err != nil {
			return err
		}
		if err = audit(ctx, tx, actor, "layout.published", id, live.Version, live.Version+1); err != nil {
			return err
		}
	}
	if err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, "DELETE FROM scheduled_layouts WHERE department_id=$1", id); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err == nil {
		s.invalidate(ctx, id)
	}
	return err
}

func (s *Service) runLayouts(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			rows, e := s.DB.Query(ctx, "SELECT department_id FROM scheduled_layouts WHERE publish_at<=statement_timestamp() ORDER BY publish_at LIMIT 100")
			if e != nil {
				continue
			}
			ids, e := pgx.CollectRows(rows, pgx.RowTo[string])
			if e != nil {
				continue
			}
			for _, id := range ids {
				if err := s.publishDue(ctx, id); err != nil && ctx.Err() == nil {
					slog.Warn("scheduled layout publication deferred", "department", id)
				}
			}
		}
	}
}

func (d Department) pendingSeat(id string, end time.Time) bool {
	if d.PublishAt != nil && end.After(*d.PublishAt) {
		for _, pending := range d.PendingSeats {
			if pending == id {
				return true
			}
		}
	}
	return false
}
