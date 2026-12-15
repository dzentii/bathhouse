package booking

import (
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type snapshotInfo struct {
	ID           string    `json:"id"`
	SavedAt      time.Time `json:"saved_at"`
	SavedBy      string    `json:"saved_by"`
	From         string    `json:"from"`
	To           string    `json:"to"`
	BathIDs      []int32   `json:"bath_ids"`
	DepartmentID string    `json:"department_id"`
}

func snapshotMissing() error {
	return platform.Err(404, "not_found", "Сохранённый отчёт не найден")
}

func (s *Service) saveSnapshot(w http.ResponseWriter, r *http.Request) {
	var in struct {
		From         string `json:"from"`
		To           string `json:"to"`
		BathID       *int32 `json:"bath_id"`
		DepartmentID string `json:"department_id"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	query := url.Values{"from": {in.From}, "to": {in.To}, "department_id": {in.DepartmentID}}
	if in.BathID != nil {
		query.Set("bath_id", strconv.Itoa(int(*in.BathID)))
	}
	from, to, err := parseReportPeriod(query)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	filters, err := parseReportFilters(query)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	actor := platform.CurrentAdmin(ctx)
	// Finish the read-only snapshot before acquiring the receipt lock. Concurrent
	// retries see the winning receipt in a fresh READ COMMITTED transaction.
	result, err := s.calculatePeriod(ctx, from, to, filters)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	op, err := platform.LoadOperation(r, tx, "admin:"+actor.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if body := op.ReplayBody(); body != nil {
		var saved snapshotInfo
		if err = json.Unmarshal(body, &saved); err != nil {
			platform.Fail(w, err)
			return
		}
		for _, bath := range saved.BathIDs {
			if !actor.CanAccessBath(bath) {
				platform.Fail(w, snapshotMissing())
				return
			}
		}
		op.Replay(w, r)
		return
	}
	meta := snapshotInfo{ID: uuid.NewString(), SavedAt: result.calculatedAt.UTC(), SavedBy: actor.ID, From: result.From, To: result.To, DepartmentID: in.DepartmentID}
	// A refund or a shift closing can fall on a day without any visits.
	for _, d := range result.Departments {
		meta.BathIDs = append(meta.BathIDs, d.BathID)
	}
	for _, x := range result.Performance.Entries {
		meta.BathIDs = append(meta.BathIDs, x.Bath)
	}
	for _, x := range result.Performance.Closings {
		meta.BathIDs = append(meta.BathIDs, x.Bath)
	}
	for _, x := range result.Performance.Sessions {
		meta.BathIDs = append(meta.BathIDs, x.Bath)
	}
	slices.Sort(meta.BathIDs)
	meta.BathIDs = slices.Compact(meta.BathIDs)
	if len(meta.BathIDs) == 0 {
		platform.Fail(w, platform.Err(404, "not_found", "Нет доступных отделений для сохранения"))
		return
	}
	_, err = tx.Exec(ctx, `INSERT INTO report_snapshots(id,saved_at,saved_by,from_date,to_date,bath_ids,department_id,report)
 VALUES($1,$2,$3,$4::text::date,$5::text::date,$6,$7,$8)`, meta.ID, meta.SavedAt, actor.ID, meta.From, meta.To, meta.BathIDs, meta.DepartmentID, result)
	if err == nil {
		err = audit(ctx, tx, actor, "report.save", meta.ID, nil, meta)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 201, meta)
}

const snapshotColumns = `id::text,saved_at,saved_by::text,to_char(from_date,'YYYY-MM-DD'),to_char(to_date,'YYYY-MM-DD'),bath_ids,department_id`
const snapshotScope = ` FROM report_snapshots WHERE (NOT $1::boolean OR bath_ids <@ $2::integer[])`

func (s *Service) snapshots(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	actor := platform.CurrentAdmin(ctx)
	window, err := platform.HistoryQuery(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if (r.URL.Query().Get("before") == "") != (r.URL.Query().Get("before_id") == "") {
		platform.Fail(w, platform.Bad("Курсор требует before и before_id"))
		return
	}
	beforeID := uuid.Max
	if r.URL.Query().Get("before_id") != "" {
		beforeID, err = uuid.Parse(window.BeforeID)
		if err != nil {
			platform.Fail(w, platform.Bad("Некорректный before_id"))
			return
		}
	}
	filters, err := parseReportFilters(r.URL.Query())
	if err != nil {
		platform.Fail(w, err)
		return
	}
	rows, err := s.DB.Query(ctx, "SELECT "+snapshotColumns+snapshotScope+` AND ($3::integer IS NULL OR $3=ANY(bath_ids))
 AND ($4='' OR department_id=$4) AND (saved_at,id)<($5,$6) ORDER BY saved_at DESC,id DESC LIMIT $7`, actor.RestrictedBaths(), actor.BathIDs, filters.bathID, filters.departmentID, window.Before, beforeID, window.Limit+1)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[snapshotInfo])
	if err != nil {
		platform.Fail(w, err)
		return
	}
	response := map[string]any{"items": items}
	if len(items) > window.Limit {
		last := items[window.Limit-1]
		response["items"] = items[:window.Limit]
		response["next_before"], response["next_before_id"] = last.SavedAt, last.ID
	}
	platform.JSON(w, 200, response)
}

func (s *Service) snapshot(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	actor := platform.CurrentAdmin(ctx)
	id, err := uuid.Parse(chi.URLParam(r, "snapshotID"))
	if err != nil {
		platform.Fail(w, snapshotMissing())
		return
	}
	var m snapshotInfo
	var report json.RawMessage
	err = s.DB.QueryRow(ctx, "SELECT "+snapshotColumns+",report"+snapshotScope+" AND id=$3", actor.RestrictedBaths(), actor.BathIDs, id).Scan(&m.ID, &m.SavedAt, &m.SavedBy, &m.From, &m.To, &m.BathIDs, &m.DepartmentID, &report)
	if err == pgx.ErrNoRows {
		err = snapshotMissing()
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"snapshot": m, "report": report})
}
