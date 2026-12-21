package booking

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

type changeRequest struct {
	Targets []string         `json:"department_ids" validate:"required,min=1,max=20,unique,dive,required,max=80"`
	Source  string           `json:"source_department_id,omitempty" validate:"max=80"`
	Copy    []string         `json:"copy,omitempty" validate:"omitempty,min=1,max=4,unique,dive,oneof=week exceptions tariffs policy"`
	Price   *priceAdjustment `json:"price_change,omitempty"`
	Days    []calendarChange `json:"days,omitempty" validate:"omitempty,min=1,max=90,unique=Date,dive"`
	Restore string           `json:"restore_before,omitempty" validate:"max=40"`
	Hash    string           `json:"preview_hash,omitempty" validate:"omitempty,len=64"`
}
type calendarChange struct {
	Date  string  `json:"date" validate:"required,datetime=2006-01-02"`
	Kind  string  `json:"day_type,omitempty" validate:"omitempty,oneof=weekday weekend holiday default"`
	Slots *[]Slot `json:"slots,omitempty"`
	Reset bool    `json:"reset_slots,omitempty"`
}
type priceAdjustment struct {
	From   string   `json:"valid_from" validate:"required,datetime=2006-01-02"`
	Until  string   `json:"valid_until,omitempty" validate:"omitempty,datetime=2006-01-02"`
	BPS    int64    `json:"basis_points" validate:"required,min=-9999,max=100000"`
	Fields []string `json:"fields" validate:"required,min=1,max=4,unique,dive,oneof=adult child hourly extra_hourly"`
}

func (in changeRequest) validate(today string) error {
	actions := 0
	if in.Source != "" && len(in.Copy) == 0 {
		return platform.Bad("Выберите разделы для копирования")
	}
	if len(in.Copy) > 0 {
		actions++
	}
	if in.Price != nil {
		actions++
	}
	if len(in.Days) > 0 {
		actions++
	}
	if in.Restore != "" {
		actions++
	}
	if actions != 1 || (in.Source != "") != (len(in.Copy) > 0) || slices.Contains(in.Targets, in.Source) || in.Restore != "" && len(in.Targets) != 1 {
		return platform.Bad("Выберите одно действие и отдельные отделения назначения")
	}
	if a := in.Price; a != nil && (a.From < today || a.Until != "" && a.Until <= a.From) {
		return platform.Bad("Проверьте период изменения цены")
	}
	for _, day := range in.Days {
		if day.Date < today || day.Reset && day.Slots != nil || !day.Reset && day.Slots == nil && day.Kind == "" {
			return platform.Bad("Проверьте дату и параметры исключения")
		}
	}
	return nil
}

// Split only changed rules. Integer multiplication is bounded by the validated
// maximum rate and basis points. Round half a kopeck up, once per base rate.
func adjustPrices(d Department, a priceAdjustment) (Tariffs, error) {
	for _, field := range a.Fields {
		if (field == "adult" || field == "child") != (d.Mode == "session") {
			return Tariffs{}, platform.Bad("Вид цены не подходит отделению")
		}
	}
	out := Tariffs{}
	for _, r := range d.Tariffs.Rules {
		from, until := max(r.ValidFrom, a.From), r.ValidUntil
		if a.Until != "" {
			until = min(until, a.Until)
		}
		if from >= until {
			out.Rules = append(out.Rules, r)
			continue
		}
		changed := r
		for _, field := range a.Fields {
			rate := map[string]*int64{"adult": &changed.Adult, "child": &changed.Child, "hourly": &changed.Hourly, "extra_hourly": &changed.ExtraHourly}[field]
			*rate = (*rate*(10000+a.BPS) + 5000) / 10000
		}
		if reflect.DeepEqual(r, changed) {
			out.Rules = append(out.Rules, r)
			continue
		}
		part := func(t Tariff, start, end string) {
			if start >= end {
				return
			}
			if start != r.ValidFrom {
				t.ID = "rate-" + platform.Hash(r.ID + ":" + start)[:24]
			}
			t.ValidFrom, t.ValidUntil = start, end
			out.Rules = append(out.Rules, t)
		}
		part(r, r.ValidFrom, from)
		part(changed, from, until)
		part(r, until, r.ValidUntil)
	}
	if len(out.Rules) > 200 {
		return out, platform.Conflict("tariff_limit", "После разделения периодов будет более 200 тарифных правил")
	}
	return out, ValidateTariffs(out, d.Mode)
}

func editDates(schedule Schedule, days []calendarChange) Schedule {
	schedule.Exceptions = maps.Clone(schedule.Exceptions)
	schedule.Calendar = maps.Clone(schedule.Calendar)
	if schedule.Exceptions == nil {
		schedule.Exceptions = map[string][]Slot{}
	}
	if schedule.Calendar == nil {
		schedule.Calendar = map[string]string{}
	}
	for _, day := range days {
		if day.Slots != nil {
			schedule.Exceptions[day.Date] = *day.Slots
		}
		if day.Reset {
			delete(schedule.Exceptions, day.Date)
		}
		switch day.Kind {
		case "default":
			delete(schedule.Calendar, day.Date)
		case "":
		default:
			schedule.Calendar[day.Date] = day.Kind
		}
	}
	return schedule
}

func restoreConfig(ctx context.Context, tx pgx.Tx, d *Department, entry string) error {
	n, err := strconv.ParseInt(strings.TrimPrefix(entry, "booking-audit:"), 10, 64)
	if err != nil || n < 1 || entry != "booking-audit:"+strconv.FormatInt(n, 10) {
		return platform.Bad("Укажите запись истории Booking")
	}
	var action string
	var data []byte
	err = tx.QueryRow(ctx, "SELECT action,before_value FROM audit WHERE id=$1 AND entity_id=$2 AND action IN ('schedule.update','tariff.update')", n, d.ID).Scan(&action, &data)
	if err == pgx.ErrNoRows {
		return platform.Err(404, "not_found", "Запись об изменении расписания или тарифов не найдена")
	}
	if err != nil {
		return err
	}
	if action == "schedule.update" {
		d.Schedule = Schedule{}
		return json.Unmarshal(data, &d.Schedule)
	}
	d.Tariffs = Tariffs{}
	return json.Unmarshal(data, &d.Tariffs)
}

func proposeChange(ctx context.Context, tx pgx.Tx, in changeRequest, d, src Department) (Department, error) {
	var err error
	switch {
	case in.Source != "":
		if src.Mode != d.Mode {
			return d, platform.Bad("Копирование доступно для отделений одного типа")
		}
		for _, part := range in.Copy {
			switch part {
			case "week":
				d.Schedule.Week = src.Schedule.Week
			case "exceptions":
				d.Schedule.Exceptions, d.Schedule.Calendar = src.Schedule.Exceptions, src.Schedule.Calendar
			case "tariffs":
				d.Tariffs = src.Tariffs
			case "policy":
				// Resource IDs and the local quota are not portable across departments.
				ids, online, release := d.CounterIDs, d.OnlineIDs, d.ReleaseBefore
				d.AdmissionPolicy = src.rulesAt(d.ServerTime)
				d.CounterIDs, d.OnlineIDs, d.ReleaseBefore = ids, online, release
			}
		}
	case in.Price != nil:
		d.Tariffs, err = adjustPrices(d, *in.Price)
	case in.Restore != "":
		err = restoreConfig(ctx, tx, &d, in.Restore)
	default:
		d.Schedule = editDates(d.Schedule, in.Days)
	}
	if err != nil {
		return d, err
	}
	if err = ValidateSchedule(d.Schedule); err != nil {
		return d, err
	}
	if err = ValidateTariffs(d.Tariffs, d.Mode); err != nil {
		return d, err
	}
	if err = d.AgePolicy.validate(); err != nil {
		return d, err
	}
	return d, validatePolicy(d)
}

type changeRow struct {
	scheduleReview
	ID              string         `json:"department_id"`
	ScheduleVersion int64          `json:"schedule_version"`
	TariffVersion   int64          `json:"tariff_version"`
	PolicyVersion   int64          `json:"policy_version"`
	Schedule        *Schedule      `json:"proposed_schedule,omitempty"`
	Tariffs         *Tariffs       `json:"proposed_tariffs,omitempty"`
	Policy          *BookingPolicy `json:"proposed_policy,omitempty"`
	Missing         []string       `json:"unpriced_dates"`
	NoSlots         bool           `json:"no_upcoming_slots"`
}
type changePlan struct {
	Items          []changeRow `json:"items"`
	Hash           string      `json:"preview_hash"`
	CanApply       bool        `json:"can_apply"`
	CheckedThrough string      `json:"checked_through"`
	Changed        int         `json:"changed_departments"`
}

// Check every fixed session or the entire sauna interval, including changes
// in the hourly rate within a single booking.
func unpricedDay(d Department, day time.Time) bool {
	for _, slot := range slotsFor(d.Schedule, day) {
		a, _ := minute(slot.Start)
		b, _ := minute(slot.End)
		if !sellable(d, Selection{StartsAt: day.Add(time.Duration(a) * time.Minute), EndsAt: day.Add(time.Duration(b) * time.Minute)}) {
			return true
		}
	}
	return false
}
func inspectChange(ctx context.Context, tx pgx.Tx, in changeRequest, before, next Department, today time.Time) (changeRow, error) {
	row := changeRow{ID: before.ID, ScheduleVersion: before.ScheduleVersion, TariffVersion: before.TariffVersion, PolicyVersion: before.PolicyVersion, Missing: []string{}, NoSlots: true}
	if !reflect.DeepEqual(before.Schedule, next.Schedule) {
		row.Schedule = &next.Schedule
	}
	if !reflect.DeepEqual(before.Tariffs, next.Tariffs) {
		row.Tariffs = &next.Tariffs
	}
	if !reflect.DeepEqual(before.AdmissionPolicy, next.AdmissionPolicy) {
		p := policy(next)
		row.Policy = &p
	}
	dates := map[string]time.Time{}
	for n := 0; n < 60; n++ {
		day := today.AddDate(0, 0, n)
		dates[day.Format(time.DateOnly)] = day
		if len(slotsFor(next.Schedule, day)) > 0 {
			row.NoSlots = false
		}
	}
	for _, day := range in.Days {
		date, _ := time.ParseInLocation(time.DateOnly, day.Date, Location)
		dates[day.Date] = date
	}
	for key, day := range dates {
		if err := ctx.Err(); err != nil {
			return row, err
		}
		if unpricedDay(next, day) {
			row.Missing = append(row.Missing, key)
		}
	}
	slices.Sort(row.Missing)
	var err error
	row.scheduleReview, err = reviewOrders(ctx, tx, next)
	return row, err
}

func saveChange(ctx context.Context, tx pgx.Tx, a platform.Admin, old, next Department, row changeRow) error {
	if row.Schedule != nil {
		if _, err := tx.Exec(ctx, "UPDATE departments SET schedule=$2,schedule_version=schedule_version+1 WHERE id=$1", old.ID, bytesJSON(next.Schedule)); err != nil {
			return err
		}
		if err := audit(ctx, tx, a, "schedule.update", old.ID, old.Schedule, next.Schedule); err != nil {
			return err
		}
	}
	if row.Tariffs != nil {
		if _, err := tx.Exec(ctx, "UPDATE departments SET tariffs=$2,tariff_version=tariff_version+1 WHERE id=$1", old.ID, bytesJSON(next.Tariffs)); err != nil {
			return err
		}
		if err := audit(ctx, tx, a, "tariff.update", old.ID, old.Tariffs, next.Tariffs); err != nil {
			return err
		}
	}
	if row.Policy != nil {
		if err := persistPolicy(ctx, tx, next); err != nil {
			return err
		}
		next.PolicyVersion++
		if err := audit(ctx, tx, a, "policy.update", old.ID, policy(old), policy(next)); err != nil {
			return err
		}
	}
	return platform.Emit(ctx, tx, "department.changed", old.ID, map[string]string{"department_id": old.ID})
}

func (s *Service) previewChanges(w http.ResponseWriter, r *http.Request) {
	s.bookingChanges(w, r, false)
}
func (s *Service) applyChanges(w http.ResponseWriter, r *http.Request) { s.bookingChanges(w, r, true) }
func (s *Service) bookingChanges(w http.ResponseWriter, r *http.Request, apply bool) {
	var in changeRequest
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	hash := in.Hash
	in.Hash = ""
	if apply != (hash != "") {
		platform.Fail(w, platform.Bad("Для применения нужен preview_hash"))
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	opts := pgx.TxOptions{}
	if !apply {
		opts = pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}
	}
	tx, err := s.DB.BeginTx(ctx, opts)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	ids := slices.Clone(in.Targets)
	if in.Source != "" {
		ids = append(ids, in.Source)
	}
	slices.Sort(ids)
	deps := map[string]Department{}
	for _, id := range ids {
		d, e := department(ctx, tx, id, apply)
		if e == nil && !a.CanAccessBath(int32(d.BathID)) {
			e = platform.Err(404, "not_found", "Отделение не найдено")
		}
		if e != nil {
			platform.Fail(w, e)
			return
		}
		deps[id] = d
	}
	var op *platform.Operation
	if apply {
		op, err = platform.LoadOperation(r, tx, "booking-changes:"+a.ID, s.Config.InternalKey)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		if op.Replay(w, r) {
			return
		}
	}
	now, err := nowDB(ctx, tx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	today := dayStart(now)
	if err = in.validate(today.Format(time.DateOnly)); err != nil {
		platform.Fail(w, err)
		return
	}
	for _, d := range deps {
		if d.Archived {
			platform.Fail(w, platform.Conflict("archived_department", "Отделение в архиве"))
			return
		}
	}
	src := deps[in.Source]
	plan := changePlan{CanApply: true, CheckedThrough: today.AddDate(0, 0, 59).Format(time.DateOnly)}
	changes := map[string]Department{}
	for _, id := range in.Targets {
		d := deps[id]
		d.ServerTime = now
		next, e := proposeChange(ctx, tx, in, d, src)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		row, e := inspectChange(ctx, tx, in, d, next, today)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		if row.Schedule != nil || row.Tariffs != nil || row.Policy != nil {
			changes[id] = next
			plan.Changed++
			if row.Conflicts > 0 || len(row.Missing) > 0 && (row.Schedule != nil || row.Tariffs != nil) {
				plan.CanApply = false
			}
		}
		plan.Items = append(plan.Items, row)
	}
	plan.CanApply = plan.CanApply && plan.Changed > 0
	plan.Hash = platform.Hash(string(bytesJSON([]any{in, plan, src.ScheduleVersion, src.TariffVersion, src.PolicyVersion})))
	if !apply {
		platform.JSON(w, 200, plan)
		return
	}
	if !platform.Equal(plan.Hash, hash) {
		platform.Fail(w, platform.Conflict("preview_changed", "Данные изменились. Повторите предпросмотр"))
		return
	}
	if !plan.CanApply {
		platform.Fail(w, platform.Conflict("change_blocked", "Проверьте изменения, действующие заказы и покрытие тарифами"))
		return
	}
	for _, row := range plan.Items {
		if next, ok := changes[row.ID]; ok {
			if err = saveChange(ctx, tx, a, deps[row.ID], next, row); err != nil {
				platform.Fail(w, err)
				return
			}
		}
	}
	if op.Commit(w, r, 200, map[string]any{"changed_departments": plan.Changed, "preview_hash": hash}) {
		for id := range changes {
			s.invalidate(ctx, id)
		}
	}
}

// Coverage is independent of occupancy and temporary closures. An intentional
// day off is different from a published interval with no matching tariff.
func (s *Service) bookingCoverage(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	bath, err := strconv.ParseInt(r.URL.Query().Get("bath_id"), 10, 32)
	if err != nil || bath < 1 {
		platform.Fail(w, platform.Bad("Укажите баню"))
		return
	}
	if !platform.CurrentAdmin(ctx).CanAccessBath(int32(bath)) {
		platform.Fail(w, platform.Err(404, "not_found", "Баня не найдена"))
		return
	}
	days := 60
	if raw := r.URL.Query().Get("days"); raw != "" {
		days, err = strconv.Atoi(raw)
		if err != nil || days < 1 || days > 90 {
			platform.Fail(w, platform.Bad("Укажите период от 1 до 90 дней"))
			return
		}
	}
	limit, offset, err := platform.Page(r)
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
	rows, err := tx.Query(ctx, "SELECT id FROM departments WHERE bath_id=$1 AND NOT archived AND mode IN ('session','sauna') ORDER BY id LIMIT $2 OFFSET $3", bath, limit, offset)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		platform.Fail(w, err)
		return
	}
	now, err := nowDB(ctx, tx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	today := dayStart(now)
	items := []map[string]any{}
	for _, id := range ids {
		d, e := department(ctx, tx, id, false)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		missing := []string{}
		last := ""
		for i := 0; i < days; i++ {
			if ctx.Err() != nil {
				return
			}
			day := today.AddDate(0, 0, i)
			if len(slotsFor(d.Schedule, day)) == 0 {
				continue
			}
			last = day.Format(time.DateOnly)
			if unpricedDay(d, day) {
				missing = append(missing, last)
			}
		}
		items = append(items, map[string]any{"department_id": id, "name": d.Name, "last_scheduled_date": last, "unpriced_dates": missing, "no_upcoming_slots": last == ""})
	}
	platform.JSON(w, 200, map[string]any{"items": items, "limit": limit, "offset": offset, "from": today.Format(time.DateOnly), "through": today.AddDate(0, 0, days-1).Format(time.DateOnly)})
}
