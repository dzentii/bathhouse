package booking

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

type Service struct {
	DB      *pgxpool.Pool
	Redis   *redis.Client
	Config  platform.Config
	pdfOnce sync.Once
	pdfs    *pdfCache
}
type queryer interface {
	QueryRow(context.Context, string, ...any) pgx.Row
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

func department(ctx context.Context, db queryer, id string, lock bool) (Department, error) {
	return loadDepartment(ctx, db, id, lock, false)
}
func loadDepartment(ctx context.Context, db queryer, id string, lock, allowInfo bool) (Department, error) {
	var d Department
	sql := "SELECT id,bath_id,bath_name,bath_address,name,mode,base_guests,max_guests,schedule,tariffs,schedule_version,tariff_version,min_duration_minutes,duration_step_minutes,start_step_minutes,buffer_minutes,archived,catalog_version,policy_version,scheme_version,online_sales_enabled,sales_paused_until,sales_pause_reason,web_hold_minutes,cash_hold_minutes,entry_lead_minutes,advance_days,max_order_seats,overtime_minutes,overtime_kopecks,counter_resource_ids,online_resource_ids,release_before_minutes,sauna_extra_from_age,sauna_deposit_percent,child_from_age,full_from_age,max_minors_per_adult,age_schedule,(SELECT publish_at FROM scheduled_layouts WHERE department_id=departments.id),(SELECT changed_ids FROM scheduled_layouts WHERE department_id=departments.id),clock_timestamp() FROM departments WHERE id=$1"
	if !allowInfo {
		sql += " AND mode<>'info'"
	}
	if lock {
		sql += " FOR UPDATE"
	}
	err := db.QueryRow(ctx, sql, id).Scan(&d.ID, &d.BathID, &d.BathName, &d.BathAddress, &d.Name, &d.Mode, &d.BaseGuests, &d.MaxGuests, &d.Schedule, &d.Tariffs, &d.ScheduleVersion, &d.TariffVersion, &d.MinDurationMinutes, &d.DurationStepMinutes, &d.StartStepMinutes, &d.BufferMinutes, &d.Archived, &d.CatalogVersion, &d.PolicyVersion, &d.SchemeVersion, &d.OnlineSalesEnabled, &d.SalesPausedUntil, &d.SalesPauseReason, &d.WebHoldMinutes, &d.CashHoldMinutes, &d.EntryLeadMinutes, &d.AdvanceDays, &d.MaxOrderSeats, &d.Minutes, &d.Rate, &d.CounterIDs, &d.OnlineIDs, &d.ReleaseBefore, &d.ExtraFromAge, &d.DepositPercent, &d.ChildFrom, &d.FullFrom, &d.MaxMinors, &d.AgeSchedule, &d.PublishAt, &d.PendingSeats, &d.ServerTime)
	if errors.Is(err, pgx.ErrNoRows) {
		return d, platform.Err(404, "not_found", "Отделение не оформляется онлайн")
	}
	return d, err
}

const orderColumns = "order_number::text,(SELECT shift_number::text FROM cash_shifts WHERE id=orders.shift_id),(SELECT shift_number::text FROM cash_shifts WHERE id=orders.handoff_shift_id AND orders.status='held' AND orders.expires_at>statement_timestamp()),id::text,department_id,status,selection,CASE WHEN contacts_purged_at IS NULL AND contact_purge_at>clock_timestamp() THEN buyer ELSE '{}'::jsonb END,quote,amount_kopecks,created_at,held_at,least(pay_until,expires_at),CASE WHEN pay_until IS NOT NULL THEN expires_at END,confirmed_at,ticket_expires_at,access_hash,request_hash,access_expires_at,contacts_purged_at,version,clock_timestamp(),booking_source,staff_actor_id::text,test_tender,cancellation_requested_at,cancellation_reviewed_at,COALESCE((SELECT CASE WHEN l.revoked_at IS NOT NULL THEN 'revoked' WHEN l.claimed_at IS NOT NULL THEN 'claimed' WHEN orders.status='held' AND least(orders.pay_until,orders.expires_at)>statement_timestamp() THEN 'pending' ELSE 'expired' END FROM payment_links l WHERE l.order_id=orders.id),''),shift_id::text,returned_seats,refunded_kopecks,move_refund_kopecks,deposit_paid_kopecks,balance_paid_at,ticket_generation,CASE WHEN status='held' AND expires_at>statement_timestamp() THEN handoff_shift_id::text END,coalesce((SELECT sum(amount) FROM closure_items WHERE order_id=orders.id AND state='desk_due'),0),coalesce((SELECT c.public_reason FROM closure_items i JOIN closures c ON c.id=i.closure_id WHERE i.order_id=orders.id ORDER BY c.created_at DESC LIMIT 1),''),coalesce(visitor_id::text,''),move_paid_kopecks,(SELECT move_data->'offer' FROM cashier_picks WHERE move_order=orders.id AND expires_at>clock_timestamp())"

func scanOrder(row pgx.Row) (Order, error) {
	var o Order
	err := row.Scan(&o.Number, &o.ShiftNumber, &o.HandoffNumber, &o.ID, &o.DepartmentID, &o.Status, &o.Selection, &o.Buyer, &o.Quote, &o.Amount, &o.CreatedAt, &o.HeldAt, &o.ExpiresAt, &o.ProcessingUntil, &o.ConfirmedAt, &o.TicketExpiresAt, &o.AccessHash, &o.RequestHash, &o.AccessExpiresAt, &o.ContactsPurgedAt, &o.Version, &o.ServerTime, &o.BookingSource, &o.StaffActorID, &o.TestTender, &o.CancellationRequested, &o.CancellationReviewed, &o.PaymentLinkStatus, &o.ShiftID, &o.Returned, &o.Refunded, &o.MoveRefund, &o.DepositPaid, &o.BalancePaidAt, &o.Generation, &o.HandoffShift, &o.ClosureDue, &o.ClosureReason, &o.VisitorID, &o.MovePaid, &o.PendingMove)
	o.BalanceDue = o.due()
	if errors.Is(err, pgx.ErrNoRows) {
		return o, platform.Err(404, "not_found", "Заказ не найден")
	}
	if err == nil && !o.ServerTime.Before(o.AccessExpiresAt) {
		o.Buyer = Buyer{}
	}
	return o, err
}
func getOrder(ctx context.Context, db queryer, id string, lock bool) (Order, error) {
	if uuid.Validate(id) != nil {
		return Order{}, platform.Err(404, "not_found", "Заказ не найден")
	}
	q := "SELECT " + orderColumns + " FROM orders WHERE id=$1"
	if lock {
		q += " FOR UPDATE"
	}
	return scanOrder(db.QueryRow(ctx, q, id))
}
func (s *Service) decorate(o *Order) {
	if o.Status == "confirmed" && o.due() == 0 && (len(o.Returned) == 0 || len(o.Returned) < len(o.Quote.Resources)) && o.TicketExpiresAt != nil && o.ServerTime.Before(*o.TicketExpiresAt) {
		o.TicketURL = s.Config.PublicURL + "/api/v1/tickets/" + s.ticketToken(o.ID, o.Generation)
	}
}
func authorize(o Order, token string) error {
	if o.StaffActorID != nil || !o.ServerTime.Before(o.AccessExpiresAt) || len(token) != 64 || !platform.Equal(o.AccessHash, platform.Hash(token)) {
		return platform.Err(404, "not_found", "Заказ не найден")
	}
	return nil
}
func normalizeBuyer(b Buyer) (Buyer, error) {
	b.Email = strings.TrimSpace(b.Email)
	if b.Email != "" && !validMail(b.Email) {
		return b, platform.Bad("Проверьте адрес электронной почты")
	}
	b.Name = strings.TrimSpace(b.Name)
	if b.Name == "" || len([]rune(b.Name)) > 100 {
		return b, platform.Bad("Имя обязательно, не более 100 символов")
	}
	for _, c := range b.Name {
		if unicode.IsControl(c) {
			return b, platform.Bad("Недопустимое имя")
		}
	}
	var digits strings.Builder
	for i, c := range strings.TrimSpace(b.Phone) {
		switch {
		case c >= '0' && c <= '9':
			digits.WriteRune(c)
		case c == '+' && i == 0:
		case c == ' ' || c == '-' || c == '(' || c == ')':
		default:
			return b, platform.Bad("Некорректный телефон")
		}
	}
	n := digits.String()
	if len(n) == 10 {
		n = "7" + n
	}
	if len(n) == 11 && n[0] == '8' {
		n = "7" + n[1:]
	}
	if len(n) < 10 || len(n) > 15 || n[0] == '0' {
		return b, platform.Bad("Телефон должен содержать 10–15 цифр")
	}
	b.Phone = "+" + n
	return b, nil
}
func idempotency(r *http.Request) (string, error) {
	k, e := platform.IdempotencyKey(r)
	if e != nil {
		return "", e
	}
	return platform.Hash(k), nil
}
func nowDB(ctx context.Context, db queryer) (time.Time, error) {
	var t time.Time
	e := db.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&t)
	return t, e
}

func expireDepartment(ctx context.Context, tx pgx.Tx, id string) error {
	rows, e := tx.Query(ctx, "UPDATE orders SET version=version+1,status='expired' WHERE department_id=$1 AND status='held' AND expires_at<=clock_timestamp() RETURNING id::text", id)
	if e != nil {
		return e
	}
	ids := []string{}
	for rows.Next() {
		var x string
		if e = rows.Scan(&x); e != nil {
			rows.Close()
			return e
		}
		ids = append(ids, x)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return e
	}
	for _, orderID := range ids {
		if _, e = tx.Exec(ctx, "UPDATE allocations SET active=false WHERE order_id=$1", orderID); e != nil {
			return e
		}
		if e = emitOrder(ctx, tx, "order.expired", orderID, map[string]string{"order_id": orderID}); e != nil {
			return e
		}
	}
	return nil
}

// All mutations use the department lock before an order lock, including administrative changes.
func (s *Service) lockedOrder(ctx context.Context, id, token string, admin bool) (pgx.Tx, Department, Order, error) {
	o, e := getOrder(ctx, s.DB, id, false)
	if e != nil {
		return nil, Department{}, o, e
	}
	if !admin {
		if e = authorizeRequest(ctx, o, token); e != nil {
			return nil, Department{}, o, e
		}
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return nil, Department{}, o, e
	}
	fail := func(err error) (pgx.Tx, Department, Order, error) {
		_ = tx.Rollback(ctx)
		return nil, Department{}, o, err
	}
	d, e := loadDepartment(ctx, tx, o.DepartmentID, true, true)
	if e != nil {
		return fail(e)
	}
	if admin && !platform.CurrentAdmin(ctx).CanAccessBath(int32(d.BathID)) {
		return fail(platform.Err(404, "not_found", "Заказ не найден"))
	}
	if e = expireDepartment(ctx, tx, d.ID); e != nil {
		return fail(e)
	}
	o, e = getOrder(ctx, tx, id, true)
	if e != nil {
		return fail(e)
	}
	if o.DepartmentID != d.ID {
		return fail(platform.Conflict("department_changed", "Отделение заказа изменилось; повторите запрос"))
	}
	if !admin {
		if e = authorizeRequest(ctx, o, token); e != nil {
			return fail(e)
		}
	}
	return tx, d, o, nil
}
func resources(ctx context.Context, db queryer, id string) ([]Resource, error) {
	rows, e := db.Query(ctx, "SELECT id,label,x,y FROM resources WHERE department_id=$1 AND active ORDER BY length(label),label", id)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	a := []Resource{}
	for rows.Next() {
		var r Resource
		if e = rows.Scan(&r.ID, &r.Label, &r.X, &r.Y); e != nil {
			return nil, e
		}
		a = append(a, r)
	}
	return a, rows.Err()
}
func selectedResources(ctx context.Context, db queryer, d Department, sel Selection) ([]Resource, error) {
	all, e := resources(ctx, db, d.ID)
	if e != nil {
		return nil, e
	}
	byID := map[string]Resource{}
	for _, r := range all {
		byID[r.ID] = r
	}
	out := make([]Resource, 0, len(sel.ResourceIDs))
	for _, id := range sel.ResourceIDs {
		r, ok := byID[id]
		if !ok {
			return nil, platform.Bad("Ресурс не принадлежит выбранному отделению")
		}
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}
func buildQuote(ctx context.Context, db queryer, d Department, sel Selection, now time.Time) (Quote, error) {
	if e := ValidateSelection(d, sel, now, true); e != nil {
		return Quote{}, e
	}
	for _, id := range sel.ResourceIDs {
		if d.pendingSeat(id, spanEnd(d, sel)) {
			return Quote{}, platform.Conflict("layout_pending", "Для места готовится новая схема. Выберите другое место")
		}
	}
	if e := checkClosure(ctx, db, d.ID, sel.StartsAt, spanEnd(d, sel), sel.ResourceIDs); e != nil {
		return Quote{}, e
	}
	a, e := selectedResources(ctx, db, d, sel)
	if e != nil {
		return Quote{}, e
	}
	return Calculate(d, sel, a)
}
func spanEnd(d Department, s Selection) time.Time {
	if d.Mode == "sauna" {
		return s.EndsAt.Add(time.Duration(d.BufferMinutes) * time.Minute)
	}
	return s.EndsAt
}
func availability(ctx context.Context, db queryer, d Department, start, end time.Time) ([]Resource, error) {
	return availabilityExcept(ctx, db, d, start, end, "")
}
func availabilityExcept(ctx context.Context, db queryer, d Department, start, end time.Time, except string) ([]Resource, error) {
	rows, e := db.Query(ctx, `SELECT r.id,r.label,r.x,r.y,CASE
 WHEN EXISTS(SELECT FROM closures c JOIN departments d ON d.bath_id=c.bath_id
 WHERE d.id=r.department_id AND (c.department_id IS NULL OR c.department_id=d.id) AND (c.resource_id IS NULL OR c.resource_id=r.id)
 AND c.resumed_at IS NULL AND c.starts_at<$3 AND c.ends_at>$2) THEN 'blocked'
 WHEN EXISTS(SELECT 1 FROM resource_blocks b WHERE b.department_id=r.department_id AND b.active AND r.id=ANY(b.resource_ids) AND tstzrange(b.starts_at,b.ends_at,'[)') && tstzrange($2,$3,'[)')) THEN 'blocked'
 WHEN EXISTS(SELECT 1 FROM allocations a JOIN orders o ON o.id=a.order_id WHERE a.resource_id=r.id AND ($4::uuid IS NULL OR a.order_id<>$4) AND a.active AND a.span && tstzrange($2,$3,'[)') AND o.status='confirmed') THEN 'booked'
 WHEN EXISTS(SELECT 1 FROM allocations a JOIN orders o ON o.id=a.order_id WHERE a.resource_id=r.id AND ($4::uuid IS NULL OR a.order_id<>$4) AND a.active AND a.span && tstzrange($2,$3,'[)') AND o.status='held' AND o.expires_at>clock_timestamp()) THEN 'held'
 WHEN EXISTS(SELECT FROM cashier_picks p WHERE p.department_id=r.department_id AND r.id=ANY(p.resource_ids)
 AND p.starts_at<$3 AND p.busy_until>$2 AND p.expires_at>clock_timestamp()) THEN 'held'
 ELSE 'free' END FROM resources r WHERE r.department_id=$1 AND r.active ORDER BY length(r.label),r.label`, d.ID, start, end, optionalOrderID(except))
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Resource{}
	for rows.Next() {
		var r Resource
		if e = rows.Scan(&r.ID, &r.Label, &r.X, &r.Y, &r.State); e != nil {
			return nil, e
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Service) requireAvailable(ctx context.Context, tx pgx.Tx, d Department, sel Selection) error {
	if err := requireAvailableExcept(ctx, tx, d, sel, ""); err != nil {
		return err
	}
	return s.ensureCatalogSale(ctx, d)
}
func optionalOrderID(s string) any {
	if s == "" {
		return nil
	}
	return s
}
func requireAvailableExcept(ctx context.Context, tx pgx.Tx, d Department, sel Selection, except string) error {
	states, err := availabilityExcept(ctx, tx, d, sel.StartsAt, spanEnd(d, sel), except)
	if err != nil {
		return err
	}
	free := make(map[string]bool, len(states))
	for _, resource := range states {
		free[resource.ID] = resource.State == "free"
	}
	var unavailable []string
	for _, id := range sel.ResourceIDs {
		if !free[id] {
			unavailable = append(unavailable, id)
		}
	}
	if len(unavailable) > 0 {
		return &platform.APIError{
			Status:  http.StatusConflict,
			Code:    "resource_unavailable",
			Message: "Часть выбора недоступна; ни один ресурс не удержан",
			Details: &platform.ErrorDetails{ResourceIDs: unavailable},
		}
	}
	return nil
}

const allGuestsSQL = `(SELECT sum((g->>'count')::int) FROM jsonb_array_elements(o.selection->'guests') g)`
const activeGuestsSQL = `CASE WHEN o.quote ? 'admission_groups' THEN
 (SELECT coalesce(sum((g->>'guests')::int),0) FROM jsonb_array_elements(o.quote->'admission_groups') g
 WHERE NOT ((g->>'guardian_seat')::int=ANY(o.returned_seats)))
 ELSE ` + allGuestsSQL + ` -cardinality(o.returned_seats) END`

// Every allocation path locks the department first. Count guests without seats
// once per order. Returned groups release their accompanying children as well.
func checkCapacity(ctx context.Context, tx pgx.Tx, d Department, id string, sel Selection) error {
	if d.Mode != "session" {
		return nil
	}
	var used int
	err := tx.QueryRow(ctx, `SELECT coalesce(sum(`+activeGuestsSQL+`),0)
 + coalesce((SELECT sum(coalesce(p.move_guests,cardinality(p.resource_ids))) FROM cashier_picks p
 WHERE p.department_id=$1 AND p.starts_at<$4 AND p.busy_until>$3 AND p.expires_at>clock_timestamp()),0)
 FROM orders o WHERE o.department_id=$1 AND o.id<>$2 AND o.starts_at<$4 AND o.ends_at>$3
 AND (o.status='confirmed' OR (o.status='held' AND o.expires_at>clock_timestamp()))
 AND EXISTS(SELECT FROM allocations a WHERE a.order_id=o.id AND a.active)`, d.ID, id, sel.StartsAt, sel.EndsAt).Scan(&used)
	if err != nil {
		return err
	}
	if used+d.AgePolicy.effective().count(sel.Guests).total() > d.MaxGuests {
		return platform.Conflict("session_capacity", "Недостаточно мест с учётом всех посетителей, включая детей")
	}
	return nil
}

func allocateOrder(ctx context.Context, tx pgx.Tx, d Department, id string, sel Selection) error {
	if err := checkCapacity(ctx, tx, d, id, sel); err != nil {
		return err
	}
	for _, resource := range sel.ResourceIDs {
		_, err := tx.Exec(ctx, `INSERT INTO allocations(order_id,resource_id,span)
			VALUES($1,$2,tstzrange($3,$4,'[)'))
			ON CONFLICT (order_id,resource_id) DO UPDATE SET span=EXCLUDED.span,active=true`,
			id, resource, sel.StartsAt, spanEnd(d, sel))
		if err != nil {
			return err
		}
	}
	return nil
}
