package booking

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func (s *Service) createStaffBooking(w http.ResponseWriter, r *http.Request) {
	s.startStaffOrder(w, r, manualBooking)
}
func (s *Service) createCashHold(w http.ResponseWriter, r *http.Request) {
	s.startStaffOrder(w, r, cashierHold)
}
func (s *Service) createPaymentLink(w http.ResponseWriter, r *http.Request) {
	s.startStaffOrder(w, r, paymentLink)
}

type staffOperation int

const (
	manualBooking staffOperation = iota
	cashierHold
	paymentLink
)

func (s *Service) startStaffOrder(w http.ResponseWriter, r *http.Request, kind staffOperation) {
	var in struct {
		HoldMinutes    *int      `json:"hold_minutes,omitempty" validate:"omitempty,min=1,max=30"`
		Selection      Selection `json:"selection" validate:"required"`
		Buyer          Buyer     `json:"buyer" validate:"required"`
		Channel        string    `json:"channel" validate:"omitempty,oneof=phone front_desk"`
		ExpectedAmount int64     `json:"expected_amount_kopecks" validate:"required,min=1"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	if kind == cashierHold {
		if in.Channel != "" {
			platform.Fail(w, platform.Bad("Канал кассы задаётся сервером"))
			return
		}
		in.Channel = "cashier"
	} else if kind == paymentLink {
		if in.Channel != "" || in.HoldMinutes != nil {
			platform.Fail(w, platform.Bad("Канал и срок ссылки определяются сервером"))
			return
		}
		in.Channel = "payment_link"
	} else if in.Channel == "" || in.HoldMinutes != nil {
		platform.Fail(w, platform.Bad("Укажите канал ручной брони без срока удержания"))
		return
	}
	buyer, err := normalizeBuyer(in.Buyer)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	if err := checkDepartmentBath(ctx, s.DB, in.Selection.DepartmentID); err != nil {
		platform.Fail(w, err)
		return
	}
	actor := platform.CurrentAdmin(ctx)
	key, err := idempotency(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	// Keep deduplication after the short-lived HTTP receipt is pruned.
	key = platform.Hash("staff-booking:" + actor.ID + ":" + key)
	in.Buyer = buyer
	in.Selection.StartsAt, in.Selection.EndsAt = in.Selection.StartsAt.UTC(), in.Selection.EndsAt.UTC()
	fingerprint := platform.KeyedHash(s.Config.InternalKey, string(bytesJSON(in)))
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	op, err := platform.LoadOperation(r, tx, "staff-booking:create:"+actor.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	// An old create receipt must not expose a transferred hold or its eventual ticket.
	if kind == cashierHold {
		var transferred bool
		err = tx.QueryRow(ctx, "SELECT COALESCE((SELECT staff_actor_id IS DISTINCT FROM $2::uuid FROM orders WHERE idempotency_hash=$1 FOR SHARE),false)", key, actor.ID).Scan(&transferred)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		if transferred {
			platform.Fail(w, platform.Conflict("hold_transferred", "Оформление передано другому кассиру"))
			return
		}
	}
	if op.Replay(w, r) {
		return
	}
	var existingID, existingFingerprint string
	err = tx.QueryRow(ctx, "SELECT id::text,request_hash FROM orders WHERE idempotency_hash=$1", key).Scan(&existingID, &existingFingerprint)
	if err == nil {
		if existingFingerprint != fingerprint {
			platform.Fail(w, platform.Conflict("idempotency_conflict", "Ключ уже использован для другой брони"))
			return
		}
		if kind == paymentLink {
			platform.Fail(w, platform.Conflict("link_unavailable", "Ссылка уже создавалась. Проверьте заказ перед повторным оформлением"))
			return
		}
		s.finishStaffBooking(w, r, op, existingID, http.StatusOK)
		return
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		platform.Fail(w, err)
		return
	}
	d, err := department(ctx, tx, in.Selection.DepartmentID, true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if err = expireDepartment(ctx, tx, d.ID); err != nil {
		platform.Fail(w, err)
		return
	}
	q, err := staffBookingQuote(ctx, tx, d, in.Selection)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if q.Amount != in.ExpectedAmount {
		platform.Fail(w, platform.Conflict("price_changed", "Цена изменилась; обновите расчёт перед созданием брони"))
		return
	}
	if err = s.requireAvailable(ctx, tx, d, in.Selection); err != nil {
		platform.Fail(w, err)
		return
	}
	id := uuid.NewString()
	action := "order.staff_confirmed"
	if kind == paymentLink {
		s.insertPaymentLink(w, r, op, id, key, fingerprint, in.Selection, buyer, q, d)
		return
	}
	if kind == cashierHold {
		action = "order.cashier_held"
		minutes := d.CashHoldMinutes
		if in.HoldMinutes != nil {
			minutes = *in.HoldMinutes
		}
		tag, e := tx.Exec(ctx, `INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,
 amount_kopecks,starts_at,ends_at,held_at,expires_at,booking_source,staff_actor_id)
 SELECT $1,$2,'held',$3,$4,$5,$6,$7,$8,$9,$10,$11,t,least($10::timestamptz,t+$12::integer*interval '1 minute'),'cashier',$13
 FROM (SELECT clock_timestamp() t) now WHERE t<$10::timestamptz`,
			id, d.ID, platform.Hash(uuid.NewString()), key, fingerprint, bytesJSON(in.Selection), bytesJSON(buyer), bytesJSON(q), q.Amount, in.Selection.StartsAt, in.Selection.EndsAt, minutes, actor.ID)
		err = e
		if e == nil && tag.RowsAffected() == 0 {
			err = platform.Conflict("order_inactive", "Сеанс уже начался")
		}
	} else {
		_, err = tx.Exec(ctx, `INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,
		amount_kopecks,starts_at,ends_at,confirmed_at,access_expires_at,contact_purge_at,booking_source,staff_actor_id)
		VALUES($1,$2,'confirmed',$3,$4,$5,$6,$7,$8,$9,$10,$11,clock_timestamp(),$11::timestamptz+interval '30 days',
		       $11::timestamptz+interval '30 days',$12,$13)`,
			id, d.ID, platform.Hash(uuid.NewString()), key, fingerprint, bytesJSON(in.Selection), bytesJSON(buyer),
			bytesJSON(q), q.Amount, in.Selection.StartsAt, in.Selection.EndsAt, in.Channel, actor.ID)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if err = allocateOrder(ctx, tx, d, id, in.Selection); err != nil {
		platform.Fail(w, err)
		return
	}
	if err = recordStaffBooking(ctx, tx, id, actor, action, in.Channel, map[string]string{"channel": in.Channel}); err != nil {
		platform.Fail(w, err)
		return
	}
	s.finishStaffBooking(w, r, op, id, http.StatusCreated)
}

type staffBookingChange struct {
	Version   int64  `json:"version" validate:"required,min=1"`
	Reason    string `json:"reason" validate:"required,max=500"`
	Placement *struct {
		ResourceIDs    []string  `json:"resource_ids" validate:"required,min=1,max=100,dive,required,max=100"`
		StartsAt       time.Time `json:"starts_at" validate:"required"`
		EndsAt         time.Time `json:"ends_at" validate:"required"`
		ExpectedAmount int64     `json:"expected_amount_kopecks" validate:"required,min=1"`
	} `json:"placement,omitempty"`
}

func (s *Service) rescheduleStaffBooking(w http.ResponseWriter, r *http.Request) {
	s.changeStaffBooking(w, r, true)
}

func (s *Service) cancelStaffBooking(w http.ResponseWriter, r *http.Request) {
	s.changeStaffBooking(w, r, false)
}

func (s *Service) changeStaffBooking(w http.ResponseWriter, r *http.Request, move bool) {
	var in staffBookingChange
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	in.Reason = strings.TrimSpace(in.Reason)
	if !platform.SafeText(in.Reason, 1, 500, false) || (in.Placement != nil) != move {
		platform.Fail(w, platform.Bad("Нужны причина и действительные параметры операции"))
		return
	}
	ctx := r.Context()
	tx, d, o, err := s.lockedOrder(ctx, chi.URLParam(r, "orderID"), "", true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if o.StaffActorID == nil || o.BookingSource == "cashier" {
		platform.Fail(w, platform.Conflict("staff_booking_required", "Действие доступно для брони, созданной сотрудником"))
		return
	}
	actor := platform.CurrentAdmin(ctx)
	op, err := platform.LoadOperation(r, tx, "staff-booking:change:"+actor.ID+":"+o.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	if o.Version != in.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Бронь уже изменилась; обновите карточку"))
		return
	}
	if o.Status != "confirmed" || !o.Selection.StartsAt.After(o.ServerTime) {
		platform.Fail(w, platform.Conflict("order_inactive", "Изменить можно только подтверждённую бронь до начала визита"))
		return
	}

	// Disable the old allocation inside this transaction. On a conflict or any
	// failed update the rollback restores it before another writer can proceed.
	if _, err = tx.Exec(ctx, "UPDATE allocations SET active=false WHERE order_id=$1 AND active", o.ID); err != nil {
		platform.Fail(w, err)
		return
	}
	action := "order.staff_cancelled"
	details := map[string]any{"reason": in.Reason}
	if move {
		err = s.moveStaffBooking(ctx, tx, d, o, in)
		action = "order.staff_rescheduled"
		details["from"] = o.Selection.StartsAt
		details["to"] = in.Placement.StartsAt
		details["previous_resource_ids"] = o.Selection.ResourceIDs
		details["resource_ids"] = in.Placement.ResourceIDs
	} else {
		_, err = tx.Exec(ctx, "UPDATE orders SET status='released',version=version+1 WHERE id=$1", o.ID)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if err = recordStaffBooking(ctx, tx, o.ID, actor, action, o.BookingSource, details); err != nil {
		platform.Fail(w, err)
		return
	}
	s.finishStaffBooking(w, r, op, o.ID, http.StatusOK)
}

func (s *Service) moveStaffBooking(ctx context.Context, tx pgx.Tx, d Department, o Order, in staffBookingChange) error {
	sel := o.Selection
	sel.ResourceIDs = in.Placement.ResourceIDs
	sel.StartsAt, sel.EndsAt = in.Placement.StartsAt.UTC(), in.Placement.EndsAt.UTC()
	q, err := staffBookingQuote(ctx, tx, d, sel)
	if err != nil {
		return err
	}
	if q.Amount != in.Placement.ExpectedAmount {
		return platform.Conflict("price_changed", "Цена изменилась; обновите расчёт перед переносом")
	}
	if err = s.requireAvailable(ctx, tx, d, sel); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `UPDATE orders SET version=version+1,selection=$2,quote=$3,amount_kopecks=$4,starts_at=$5,ends_at=$6,
		access_expires_at=$6::timestamptz+interval '30 days',contact_purge_at=$6::timestamptz+interval '30 days' WHERE id=$1`,
		o.ID, bytesJSON(sel), bytesJSON(q), q.Amount, sel.StartsAt, sel.EndsAt); err != nil {
		return err
	}
	return allocateOrder(ctx, tx, d, o.ID, sel)
}

func staffBookingQuote(ctx context.Context, tx pgx.Tx, d Department, sel Selection) (Quote, error) {
	now, err := nowDB(ctx, tx)
	if err != nil {
		return Quote{}, err
	}
	if err = requireSales(d, now); err != nil {
		return Quote{}, err
	}
	q, err := buildQuote(ctx, tx, d, sel, now)
	q.Preliminary = false
	return q, err
}

func (s *Service) finishStaffBooking(w http.ResponseWriter, r *http.Request, op *platform.Operation, id string, status int) {
	o, err := getOrder(r.Context(), op.Tx, id, false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	s.decorate(&o)
	op.BindOrder(o.ID, o.AccessExpiresAt)
	op.Commit(w, r, status, o)
}

func recordStaffBooking(ctx context.Context, tx pgx.Tx, id string, actor platform.Admin, action, channel string, details any) error {
	_, err := tx.Exec(ctx, "INSERT INTO order_history(order_id,actor_id,action,details,actor_name) VALUES($1,$2,$3,$4,$5)", id, actor.ID, action, bytesJSON(details), actor.DisplayName)
	if err != nil {
		return err
	}
	if err = audit(ctx, tx, actor, action, id, nil, map[string]string{"channel": channel}); err != nil {
		return err
	}
	return platform.Emit(ctx, tx, action, id, map[string]string{"order_id": id, "channel": channel})
}
