package booking

import (
	"context"
	"github.com/jackc/pgx/v5"
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
)

type BookingPolicy struct {
	AdmissionPolicy
	OnlineSalesEnabled  bool       `json:"online_sales_enabled"`
	SalesPausedUntil    *time.Time `json:"sales_paused_until"`
	SalesPauseReason    string     `json:"sales_pause_reason"`
	Version             int64      `json:"version"`
	BaseGuests          int        `json:"base_guests"`
	MaxGuests           int        `json:"max_guests"`
	MinDurationMinutes  int        `json:"min_duration_minutes"`
	DurationStepMinutes int        `json:"duration_step_minutes"`
	StartStepMinutes    int        `json:"start_step_minutes"`
	BufferMinutes       int        `json:"buffer_minutes"`
}

func policy(d Department) BookingPolicy {
	now := d.ServerTime
	if now.IsZero() {
		now = time.Now()
	}
	d = salesView(d, now)
	return BookingPolicy{AdmissionPolicy: d.AdmissionPolicy, Version: d.PolicyVersion, BaseGuests: d.BaseGuests, MaxGuests: d.MaxGuests, MinDurationMinutes: d.MinDurationMinutes, DurationStepMinutes: d.DurationStepMinutes, StartStepMinutes: d.StartStepMinutes, BufferMinutes: d.BufferMinutes, OnlineSalesEnabled: d.OnlineSalesEnabled, SalesPausedUntil: d.SalesPausedUntil, SalesPauseReason: d.SalesPauseReason}
}
func validatePolicy(d Department) error {
	if d.BaseGuests < 1 || d.MaxGuests < d.BaseGuests || d.MaxGuests > 1000 || d.MinDurationMinutes < 1 || d.MinDurationMinutes > 1440 || d.DurationStepMinutes < 1 || d.DurationStepMinutes > 1440 || d.StartStepMinutes < 1 || d.StartStepMinutes > 1440 || d.BufferMinutes < 0 || d.BufferMinutes > 240 {
		return platform.Bad("Недопустимые вместимость, шаги времени или перерыв")
	}
	if d.Mode == "sauna" && d.MinDurationMinutes%d.DurationStepMinutes != 0 {
		return platform.Bad("Минимальная длительность должна быть кратна шагу длительности")
	}
	if d.Mode == "session" && d.BufferMinutes != 0 {
		return platform.Bad("Для сеансов перерывы задаются расписанием; buffer_minutes должен быть 0")
	}
	return nil
}
func (s *Service) getPolicy(w http.ResponseWriter, r *http.Request) {
	d, err := department(r.Context(), s.DB, chi.URLParam(r, "departmentID"), false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, policy(d))
}
func (s *Service) patchPolicy(w http.ResponseWriter, r *http.Request) {
	var in struct {
		salesPatch
		AgeSchedule      *[]AgeChange `json:"age_schedule" validate:"omitempty,max=32,dive"`
		MaxMinors        *int         `json:"max_minors_per_adult" validate:"omitempty,min=0,max=1000"`
		ChildFrom        *int         `json:"child_from_age" validate:"omitempty,min=1,max=17"`
		FullFrom         *int         `json:"full_from_age" validate:"omitempty,min=2,max=18"`
		DepositPercent   *int         `json:"sauna_deposit_percent" validate:"omitempty,oneof=0 50"`
		OnlineIDs        *[]string    `json:"online_resource_ids" validate:"omitempty,max=1000,unique,dive,required,max=100"`
		CounterIDs       *[]string    `json:"counter_resource_ids" validate:"omitempty,max=1000,unique,dive,required,max=100"`
		ReleaseBefore    *int         `json:"release_before_minutes" validate:"omitempty,min=0,max=1440"`
		ExtraFromAge     *int         `json:"sauna_extra_from_age" validate:"omitempty,min=0,max=18"`
		Minutes          *int         `json:"overtime_minutes" validate:"omitempty,min=1,max=1440"`
		Rate             *int         `json:"overtime_kopecks" validate:"omitempty,min=0,max=100000000"`
		WebHoldMinutes   *int         `json:"web_hold_minutes" validate:"omitempty,min=1,max=30"`
		CashHoldMinutes  *int         `json:"cash_hold_minutes" validate:"omitempty,min=1,max=30"`
		EntryLeadMinutes *int         `json:"entry_lead_minutes" validate:"omitempty,min=0,max=60"`
		AdvanceDays      *int         `json:"advance_days" validate:"omitempty,min=1,max=31"`
		MaxOrderSeats    *int         `json:"max_order_seats" validate:"omitempty,min=1,max=100"`
		Version          int64        `json:"version" validate:"required,min=1"`
		BaseGuests       *int         `json:"base_guests"`
		MaxGuests        *int         `json:"max_guests"`
		MinDuration      *int         `json:"min_duration_minutes"`
		DurationStep     *int         `json:"duration_step_minutes"`
		StartStep        *int         `json:"start_step_minutes"`
		Buffer           *int         `json:"buffer_minutes"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	if in.AgeSchedule == nil && in.MaxMinors == nil && in.ChildFrom == nil && in.FullFrom == nil && in.BaseGuests == nil && in.MaxGuests == nil && in.MinDuration == nil && in.DurationStep == nil && in.StartStep == nil && in.Buffer == nil && in.WebHoldMinutes == nil && in.CashHoldMinutes == nil && in.EntryLeadMinutes == nil && in.AdvanceDays == nil && in.MaxOrderSeats == nil && in.Minutes == nil && in.Rate == nil && in.OnlineIDs == nil && in.CounterIDs == nil && in.ReleaseBefore == nil && in.ExtraFromAge == nil && in.DepositPercent == nil && !in.present() {
		platform.Fail(w, platform.Bad("Не заданы изменения"))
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
	if d.PolicyVersion != in.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Политика бронирования уже изменена"))
		return
	}
	if err = expireDepartment(r.Context(), tx, d.ID); err != nil {
		platform.Fail(w, err)
		return
	}
	d.ServerTime, err = nowDB(r.Context(), tx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	before := policy(d)
	proposed, err := applySalesPatch(d, in.salesPatch, d.ServerTime)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if d.Mode != "session" && (in.AgeSchedule != nil || in.MaxMinors != nil || in.ChildFrom != nil || in.FullFrom != nil) {
		platform.Fail(w, platform.Bad("Настройка детского тарифа доступна для сеансов"))
		return
	}
	if in.AgeSchedule != nil {
		if err = validateAgeSchedule(*in.AgeSchedule, d.ServerTime); err != nil {
			platform.Fail(w, err)
			return
		}
		proposed.AgeSchedule = *in.AgeSchedule
	}
	if in.DepositPercent != nil {
		if d.Mode != "sauna" && *in.DepositPercent != 0 {
			platform.Fail(w, platform.Bad("Предоплата доступна только для саун"))
			return
		}
		proposed.DepositPercent = *in.DepositPercent
	}
	if in.ExtraFromAge != nil {
		if d.Mode != "sauna" {
			platform.Fail(w, platform.Bad("Возраст доплаты задаётся для сауны"))
			return
		}
		proposed.ExtraFromAge = in.ExtraFromAge
	}
	for _, group := range []struct {
		ids    *[]string
		target *[]string
	}{
		{in.CounterIDs, &proposed.CounterIDs}, {in.OnlineIDs, &proposed.OnlineIDs},
	} {
		if group.ids == nil {
			continue
		}
		var count int
		if err = tx.QueryRow(r.Context(), "SELECT count(*) FROM resources WHERE department_id=$1 AND active AND id=ANY($2::text[])", d.ID, *group.ids).Scan(&count); err != nil {
			platform.Fail(w, err)
			return
		}
		if len(*group.ids) != count {
			platform.Fail(w, platform.Bad("Проверьте номера активных мест отделения"))
			return
		}
		*group.target = *group.ids
	}
	if hasOnlineSeat(proposed, proposed.CounterIDs) {
		platform.Fail(w, platform.Bad("Одно место нельзя одновременно оставить для кассы и для онлайн-продаж"))
		return
	}
	for _, field := range []struct {
		value  *int
		target *int
	}{{in.MaxMinors, &proposed.MaxMinors}, {in.ChildFrom, &proposed.ChildFrom}, {in.FullFrom, &proposed.FullFrom}, {in.ReleaseBefore, &proposed.ReleaseBefore}, {in.Minutes, &proposed.Minutes}, {in.Rate, &proposed.Rate}, {in.WebHoldMinutes, &proposed.WebHoldMinutes}, {in.CashHoldMinutes, &proposed.CashHoldMinutes}, {in.EntryLeadMinutes, &proposed.EntryLeadMinutes}, {in.AdvanceDays, &proposed.AdvanceDays}, {in.MaxOrderSeats, &proposed.MaxOrderSeats}, {in.BaseGuests, &proposed.BaseGuests}, {in.MaxGuests, &proposed.MaxGuests}, {in.MinDuration, &proposed.MinDurationMinutes}, {in.DurationStep, &proposed.DurationStepMinutes}, {in.StartStep, &proposed.StartStepMinutes}, {in.Buffer, &proposed.BufferMinutes}} {
		if field.value != nil {
			*field.target = *field.value
		}
	}
	if err = proposed.AgePolicy.validate(); err != nil {
		platform.Fail(w, err)
		return
	}
	if err = validatePolicy(proposed); err != nil {
		platform.Fail(w, err)
		return
	}
	if d.Mode == "session" && proposed.MaxGuests < d.MaxGuests {
		var exceeds bool
		err = tx.QueryRow(r.Context(), `SELECT EXISTS(SELECT FROM orders o WHERE o.department_id=$1
 AND o.ends_at>clock_timestamp() AND o.status IN ('held','confirmed')
 AND EXISTS(SELECT FROM allocations a WHERE a.order_id=o.id AND a.active)
 GROUP BY o.starts_at HAVING sum(`+activeGuestsSQL+`)>$2)`, d.ID, proposed.MaxGuests).Scan(&exceeds)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		if exceeds {
			platform.Fail(w, platform.Conflict("existing_order_conflict", "Вместимость меньше числа гостей уже занятого сеанса"))
			return
		}
	}
	if proposed.BaseGuests != d.BaseGuests || proposed.MaxGuests != d.MaxGuests || proposed.MinDurationMinutes != d.MinDurationMinutes || proposed.DurationStepMinutes != d.DurationStepMinutes || proposed.StartStepMinutes != d.StartStepMinutes || proposed.BufferMinutes != d.BufferMinutes {
		rows, err := tx.Query(r.Context(), "SELECT selection,quote->'age_policy' FROM orders o WHERE department_id=$1 AND status IN ('held','confirmed') AND ends_at>clock_timestamp() AND EXISTS(SELECT FROM allocations a WHERE a.order_id=o.id AND a.active)", d.ID)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		validation := proposed
		validation.Archived = false
		for rows.Next() {
			var sel Selection
			var saved *AgePolicy
			if err = rows.Scan(&sel, &saved); err != nil {
				rows.Close()
				platform.Fail(w, err)
				return
			}
			validation.AgeSchedule = nil
			validation.AgePolicy = AgePolicy{ChildFrom: 3, FullFrom: 8}
			if saved != nil {
				validation.AgePolicy = *saved
			}
			if proposed.BufferMinutes != d.BufferMinutes || ValidateSelection(validation, sel, sel.StartsAt, false) != nil {
				rows.Close()
				platform.Fail(w, platform.Conflict("existing_order_conflict", "Правило нарушает действующее удержание или подтверждённый заказ"))
				return
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			platform.Fail(w, err)
			return
		}
	}
	err = persistPolicy(r.Context(), tx, proposed)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	proposed.PolicyVersion++
	after := policy(proposed)
	if err = audit(r.Context(), tx, platform.CurrentAdmin(r.Context()), "policy.update", d.ID, before, after); err != nil {
		platform.Fail(w, err)
		return
	}
	if err = platform.Emit(r.Context(), tx, "department.changed", d.ID, map[string]string{"department_id": d.ID}); err != nil {
		platform.Fail(w, err)
		return
	}
	op.AfterCommit = func() { s.invalidate(r.Context(), d.ID) }
	op.Commit(w, r, 200, after)
}

func persistPolicy(ctx context.Context, tx pgx.Tx, proposed Department) error {
	_, err := tx.Exec(ctx, "UPDATE departments SET base_guests=$2,max_guests=$3,min_duration_minutes=$4,duration_step_minutes=$5,start_step_minutes=$6,buffer_minutes=$7,online_sales_enabled=$8,sales_paused_until=$9,sales_pause_reason=$10,web_hold_minutes=$11,cash_hold_minutes=$12,entry_lead_minutes=$13,advance_days=$14,max_order_seats=$15,overtime_minutes=$16,overtime_kopecks=$17,counter_resource_ids=$18,release_before_minutes=$19,sauna_extra_from_age=$20,sauna_deposit_percent=$21,child_from_age=$22,full_from_age=$23,max_minors_per_adult=$24,age_schedule=$25,online_resource_ids=$26,policy_version=policy_version+1 WHERE id=$1", proposed.ID, proposed.BaseGuests, proposed.MaxGuests, proposed.MinDurationMinutes, proposed.DurationStepMinutes, proposed.StartStepMinutes, proposed.BufferMinutes, proposed.OnlineSalesEnabled, proposed.SalesPausedUntil, proposed.SalesPauseReason, proposed.WebHoldMinutes, proposed.CashHoldMinutes, proposed.EntryLeadMinutes, proposed.AdvanceDays, proposed.MaxOrderSeats, proposed.Minutes, proposed.Rate, proposed.CounterIDs, proposed.ReleaseBefore, proposed.ExtraFromAge, proposed.DepositPercent, proposed.ChildFrom, proposed.FullFrom, proposed.MaxMinors, proposed.AgeSchedule, proposed.OnlineIDs)
	return err
}
