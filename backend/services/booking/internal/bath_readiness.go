package booking

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

func (s *Service) catalogSales(ctx context.Context, bath int, department string) (platform.BathSales, error) {
	var view platform.BathSales
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	path := s.Config.CatalogURL + "/internal/baths/" + strconv.Itoa(bath) + "/sales"
	if department != "" {
		path += "?department_id=" + url.QueryEscape(department)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, path, nil)
	if err == nil {
		err = internalResponse(ctx, req, s.Config.InternalKey, &view)
	}
	var api *platform.APIError
	if errors.As(err, &api) && api.Status == 404 && department == "" {
		return view, err
	}
	if err != nil || view.ID != bath || view.Items == nil || view.Version < 1 {
		return view, platform.Err(503, "catalog_unavailable", "Не удалось проверить состояние бани")
	}
	return view, nil
}

// Recheck only new allocations. Existing tickets, cancellations and refunds
// remain usable during a catalog outage or after archival.
func (s *Service) ensureCatalogSale(ctx context.Context, d Department) error {
	view, err := s.catalogSales(ctx, d.BathID, d.ID)
	if err != nil {
		return err
	}
	if !view.Active || len(view.Items) != 1 || view.Items[0].ID != d.ID || !view.Items[0].Active || d.Archived {
		return platform.Conflict("sales_closed", "Баня или отделение недоступны для новых продаж")
	}
	if view.Items[0].Sync != "ready" || view.Items[0].Mode != d.Mode {
		return platform.Conflict("sync_pending", "Дождитесь синхронизации отделения")
	}
	return nil
}

type bathEntry struct {
	platform.SalesDepartment
	Check     *readinessReport `json:"configuration"`
	Orders    int              `json:"active_orders"`
	Inside    int              `json:"inside_guests"`
	Ready     bool             `json:"ready"`
	Available bool             `json:"has_availability"`
	Issues    []string         `json:"issues"`
}
type bathReport struct {
	ID        int         `json:"bath_id"`
	Version   int64       `json:"version"`
	Active    bool        `json:"active"`
	At        time.Time   `json:"checked_at"`
	Through   string      `json:"checked_through"`
	Ready     bool        `json:"ready"`
	Available bool        `json:"has_availability"`
	Issues    []string    `json:"issues"`
	Items     []bathEntry `json:"items"`
}

func (s *Service) bathReadiness(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(chi.URLParam(r, "bathID"), 10, 32)
	if err != nil || id < 1 {
		platform.Fail(w, platform.Bad("Укажите баню"))
		return
	}
	ctx := r.Context()
	if !platform.CurrentAdmin(ctx).CanAccessBath(int32(id)) {
		platform.Fail(w, platform.Err(404, "not_found", "Баня не найдена"))
		return
	}
	view, err := s.catalogSales(ctx, int(id), "")
	if err != nil {
		platform.Fail(w, err)
		return
	}
	tx, err := s.DB.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	now, err := nowDB(ctx, tx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	out := bathReport{ID: view.ID, Version: view.Version, Active: view.Active, At: now, Through: dayStart(now).AddDate(0, 0, 7).Format(time.DateOnly), Issues: []string{}, Items: []bathEntry{}}
	if !view.Active {
		out.Issues = append(out.Issues, "bath_archived")
	}
	total, ready := 0, 0
	for _, item := range view.Items {
		row, e := inspectBathEntry(ctx, tx, view.ID, view.Active, item, now)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		out.Items = append(out.Items, row)
		if item.Mode == "info" || !item.Active {
			continue
		}
		total++
		if row.Ready {
			ready++
		}
		out.Available = out.Available || row.Available
	}
	if total == 0 {
		out.Issues = append(out.Issues, "no_online_departments")
	} else if ready < total {
		out.Issues = append(out.Issues, "departments_not_ready")
	}
	out.Ready = len(out.Issues) == 0
	platform.JSON(w, 200, out)
}

func inspectBathEntry(ctx context.Context, tx pgx.Tx, bath int, active bool, item platform.SalesDepartment, now time.Time) (bathEntry, error) {
	row := bathEntry{SalesDepartment: item, Issues: []string{}}
	err := tx.QueryRow(ctx, `SELECT
 (SELECT count(*) FROM orders o JOIN departments d ON d.id=o.department_id WHERE d.bath_id=$1 AND d.id=$2 AND o.ends_at>$3
 AND (o.status='held' AND o.expires_at>$3 OR o.status='confirmed' AND (cardinality(o.returned_seats)=0 OR cardinality(o.returned_seats)<jsonb_array_length(o.quote->'resources')))),
 (SELECT coalesce(sum(`+visitGuestCount+`),0) FROM ticket_visits v JOIN orders o ON o.id=v.order_id JOIN departments d ON d.id=o.department_id WHERE d.bath_id=$1 AND d.id=$2 AND v.exited_at IS NULL)`, bath, item.ID, now).Scan(&row.Orders, &row.Inside)
	if err != nil {
		return row, err
	}
	if !active {
		row.Issues = append(row.Issues, "bath_archived")
	}
	if !item.Active {
		row.Issues = append(row.Issues, "archived")
	}
	if item.Sync != "ready" {
		row.Issues = append(row.Issues, "sync_"+item.Sync)
	}
	if item.Mode == "info" {
		return row, nil
	}
	d, err := department(ctx, tx, item.ID, false)
	var api *platform.APIError
	if errors.As(err, &api) && api.Status == 404 || err == nil && (d.BathID != bath || d.Mode != item.Mode) {
		row.Issues = append(row.Issues, "booking_mismatch")
		return row, nil
	}
	if err != nil {
		return row, err
	}
	if d.Archived != (!active || !item.Active) {
		row.Issues = append(row.Issues, "booking_mismatch")
	}
	d.ServerTime = now
	if !salesEnabled(d, now) {
		row.Issues = append(row.Issues, "sales_paused")
	}
	end := dayStart(now).AddDate(0, 0, 8).Add(time.Duration(d.BufferMinutes) * time.Minute)
	snap, err := readAvailability(ctx, tx, d, now, end, now)
	if err != nil {
		return row, err
	}
	check, err := inspectReadiness(ctx, d, snap.resources, func(sel Selection) {
		if d.channelAt(sel.StartsAt) == "counter" || row.Available || len(row.Issues) > 0 || d.Mode == "session" && snap.occupied[sel.StartsAt.Unix()] >= d.MaxGuests {
			return
		}
		reserved := d.counterReserve(sel.StartsAt, now)
		until := spanEnd(d, sel)
		for _, seat := range snap.resources {
			if !reserved[seat.ID] && !d.pendingSeat(seat.ID, until) && snap.state(seat.ID, sel.StartsAt, until) == "free" {
				row.Available = true
				break
			}
		}
	})
	if err != nil {
		return row, err
	}
	row.Check = &check
	if !check.Ready && !d.Archived {
		row.Issues = append(row.Issues, "configuration_invalid")
	}
	row.Ready = check.Ready && len(row.Issues) == 0
	return row, nil
}
