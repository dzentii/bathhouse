package booking

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func cancelAffected(ctx context.Context, tx pgx.Tx, id string, item impact) error {
	o := item.order
	var refundID *string
	var err error
	if item.State == "released" {
		_, err = tx.Exec(ctx, `UPDATE orders SET status='released',handoff_shift_id=NULL,version=version+1 WHERE id=$1`, o.ID)
		if err == nil {
			_, err = tx.Exec(ctx, "UPDATE payment_links SET revoked_at=clock_timestamp(),secret_hash=NULL WHERE order_id=$1 AND secret_hash IS NOT NULL", o.ID)
		}
		if err == nil {
			_, err = tx.Exec(ctx, "UPDATE allocations SET active=false WHERE order_id=$1 AND active", o.ID)
		}
		if err == nil {
			err = emitOrder(ctx, tx, "order.released", o.ID, map[string]string{"order_id": o.ID})
		}
	} else {
		if o.Quote.Mode != "info" {
			resources := make([]string, 0, len(item.Seats))
			for _, index := range item.Seats {
				resources = append(resources, o.Quote.Resources[index-1].ID)
			}
			tag, e := tx.Exec(ctx, `UPDATE allocations SET active=false WHERE order_id=$1 AND active AND resource_id=ANY($2::text[])`, o.ID, resources)
			if e != nil {
				return e
			}
			if tag.RowsAffected() != int64(len(resources)) {
				return platform.Conflict("allocation_mismatch", "Проверьте занятость отменяемых мест")
			}
		}
		if item.Method == "web" {
			v := refundPreview{Version: o.Version, Seats: item.Seats, Amount: item.Amount, Base: item.Amount, Method: "web", Test: true}
			rid, e := recordRefund(ctx, tx, o, v, nil, "facility_closure", "", true)
			if e != nil {
				return e
			}
			refundID = &rid
		} else {
			// Invalidate admission immediately, but never book a till payout without a cashier.
			_, err = tx.Exec(ctx, `UPDATE orders SET returned_seats=returned_seats||$2::int[],version=version+1 WHERE id=$1`, o.ID, item.Seats)
		}
	}
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO closure_items(closure_id,order_id,state,method,amount,seats,refund_id) VALUES($1,$2,$3,$4,$5,$6,$7)`, id, o.ID, item.State, item.Method, item.Amount, item.Seats, refundID)
	if err != nil {
		return err
	}
	return operationalEvent(ctx, tx, "order.facility_cancelled", o.ID, map[string]any{"closure_id": id, "seat_indices": item.Seats, "refund_kopecks": item.Amount, "state": item.State})
}

func (s *Service) closureList(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	public := a.ID == ""
	q := r.URL.Query()
	limit, offset, err := platform.Page(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	var bath int64
	if public || q.Get("bath_id") != "" {
		bath, err = strconv.ParseInt(q.Get("bath_id"), 10, 32)
		if err != nil || bath <= 0 {
			platform.Fail(w, platform.Bad("Укажите bath_id"))
			return
		}
	}
	columns := `c.bath_id,coalesce(c.department_id,'') AS department_id,coalesce(c.resource_id,'') AS resource_id,c.starts_at,c.ends_at,c.public_reason,c.mode`
	where := ` WHERE ($1::int=0 OR c.bath_id=$1) AND ($2='' OR c.department_id IS NULL OR c.department_id=$2)`
	args := []any{bath, q.Get("department_id"), limit, offset}
	if public {
		where += ` AND c.resumed_at IS NULL AND c.ends_at>statement_timestamp()`
	} else {
		columns += `,c.id::text AS closure_id,c.version,c.created_at,c.actor_id::text,c.resumed_at,c.resumed_by::text,c.resume_reason,
 (SELECT count(*) FROM closure_items WHERE closure_id=c.id) AS affected,
 (SELECT coalesce(sum(amount),0)::bigint FROM closure_items WHERE closure_id=c.id AND state='desk_due') AS desk_due_kopecks,
 (SELECT count(*) FROM closure_items WHERE closure_id=c.id AND contact IN ('pending','retry')) AS pending_contacts`
		where += ` AND (NOT $5::boolean OR c.bath_id=ANY($6::int[]))`
		args = append(args, a.RestrictedBaths(), a.BathIDs)
	}
	order := "c.created_at DESC,c.id"
	if public {
		order = "c.starts_at,c.id"
	}
	rows, err := s.DB.Query(ctx, "SELECT "+columns+" FROM closures c"+where+" ORDER BY "+order+" LIMIT $3 OFFSET $4", args...)
	closurePage(w, rows, err, limit, offset)
}
func closurePage(w http.ResponseWriter, rows pgx.Rows, err error, limit, offset int) {
	if err != nil {
		platform.Fail(w, err)
		return
	}
	items, err := pgx.CollectRows(rows, pgx.RowToMap)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "limit": limit, "offset": offset})
}

func (s *Service) closureAccess(r *http.Request) (string, error) {
	id := chi.URLParam(r, "closureID")
	if uuid.Validate(id) != nil {
		return "", missingClosure()
	}
	err := s.checkBathByUUID(r.Context(), "SELECT bath_id FROM closures WHERE id=$1", id, "Закрытие не найдено")
	return id, err
}

func (s *Service) closureOrders(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, err := s.closureAccess(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	limit, offset, err := platform.Page(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	filter := r.URL.Query().Get("filter")
	switch filter {
	case "", "contact", "desk_due", "inside":
	default:
		platform.Fail(w, platform.Bad("Проверьте фильтр"))
		return
	}
	cashier := platform.CurrentAdmin(ctx).Role == "cashier"
	rows, err := s.DB.Query(ctx, `SELECT o.order_number::text,i.order_id::text,i.version,o.department_id,o.starts_at,i.state,i.method,i.seats AS seat_indices,i.amount AS refund_kopecks,
 i.contact,i.contacted_at,i.contacted_by::text,i.refund_id::text,
 CASE WHEN i.method='web' THEN EXISTS(SELECT FROM refund_checks rc WHERE rc.order_id=i.order_id) END AS reconciliation_pending,
 CASE WHEN NOT $4 AND o.contacts_purged_at IS NULL AND o.contact_purge_at>statement_timestamp() AND o.access_expires_at>statement_timestamp() THEN o.buyer->>'name' END AS buyer_name,
 CASE WHEN NOT $4 AND o.contacts_purged_at IS NULL AND o.contact_purge_at>statement_timestamp() AND o.access_expires_at>statement_timestamp() THEN o.buyer->>'phone' END AS phone,
 coalesce((SELECT sum(`+visitGuestCount+`) FROM ticket_visits v WHERE v.order_id=o.id AND exited_at IS NULL AND (v.seat_index=0 OR v.seat_index=ANY(i.seats))),0)::int AS inside_guests
 FROM closure_items i JOIN orders o ON o.id=i.order_id WHERE i.closure_id=$1
 AND (NOT $4 OR i.state IN ('desk_due','desk_paid'))
 AND CASE $5::text WHEN 'desk_due' THEN i.state='desk_due' WHEN 'contact' THEN i.contact IN ('pending','retry')
 WHEN 'inside' THEN EXISTS(SELECT FROM ticket_visits v WHERE v.order_id=i.order_id AND exited_at IS NULL AND (seat_index=0 OR seat_index=ANY(i.seats))) ELSE true END
 ORDER BY o.starts_at,i.order_id LIMIT $2 OFFSET $3`, id, limit, offset, cashier, filter)
	closurePage(w, rows, err, limit, offset)
}

func (s *Service) resumeClosure(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Version int64  `json:"version" validate:"min=1"`
		Reason  string `json:"reason" validate:"required,max=300"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	in.Reason = strings.TrimSpace(in.Reason)
	if !platform.SafeText(in.Reason, 3, 300, false) {
		platform.Fail(w, platform.Bad("Укажите причину"))
		return
	}
	id, err := s.closureAccess(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	op, err := platform.LoadOperation(r, tx, "closure:"+a.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	tag, err := tx.Exec(ctx, `UPDATE closures SET resumed_at=clock_timestamp(),resumed_by=$2,resume_reason=$3,version=version+1
 WHERE id=$1 AND version=$4 AND resumed_at IS NULL AND ends_at>clock_timestamp()`, id, a.ID, in.Reason, in.Version)
	if err == nil && tag.RowsAffected() != 1 {
		err = platform.Conflict("version_conflict", "Обновите список закрытий")
	}
	if err == nil {
		err = audit(ctx, tx, a, "closure.resumed", id, nil, in)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 200, map[string]any{"closure_id": id, "version": in.Version + 1})
}

func (s *Service) closureContact(w http.ResponseWriter, r *http.Request) {
	s.changeClosureItem(w, r, false)
}
func (s *Service) closureSettle(w http.ResponseWriter, r *http.Request) {
	s.changeClosureItem(w, r, true)
}
func (s *Service) changeClosureItem(w http.ResponseWriter, r *http.Request, settle bool) {
	var in struct {
		Version int64  `json:"version" validate:"min=1"`
		Contact string `json:"contact" validate:"omitempty,oneof=reached retry unreachable not_needed"`
		Shift   string `json:"shift_id" validate:"omitempty,uuid"`
		Amount  int64  `json:"expected_amount_kopecks" validate:"min=0"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	if settle != (in.Shift != "") || settle != (in.Amount > 0) || settle == (in.Contact != "") {
		platform.Fail(w, platform.Bad("Проверьте поля операции"))
		return
	}
	id, err := s.closureAccess(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	tx, d, o, err := s.lockedOrder(ctx, chi.URLParam(r, "orderID"), "", true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	op, err := platform.LoadOperation(r, tx, "closure:"+a.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	var state, method string
	var amount, version int64
	var seats []int
	err = tx.QueryRow(ctx, `SELECT state,method,amount,version,seats FROM closure_items WHERE closure_id=$1 AND order_id=$2 FOR UPDATE`, id, o.ID).Scan(&state, &method, &amount, &version, &seats)
	if err == pgx.ErrNoRows {
		err = missingClosure()
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if version != in.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Обновите список заказов"))
		return
	}
	if settle {
		if state != "desk_due" || method != o.TestTender || amount != in.Amount || amount > o.received()-o.Refunded {
			platform.Fail(w, platform.Conflict("refund_changed", "Проверьте статус, сумму возврата и смену"))
			return
		}
		if err = registerSale(ctx, tx, in.Shift, d.BathID); err == nil && method == "cash" {
			var shift cashShift
			shift, err = readShift(ctx, tx, in.Shift)
			if err == nil && shift.Expected < amount {
				err = platform.Conflict("insufficient_cash", "В смене недостаточно наличных")
			}
		}
		if err == nil {
			var rid string
			rid, err = recordRefund(ctx, tx, o, refundPreview{Version: o.Version, Method: method, Amount: amount, Base: amount, Seats: seats, Test: true}, &in.Shift, "facility_closure", "", true)
			if err == nil {
				_, err = tx.Exec(ctx, "UPDATE closure_items SET state='desk_paid',refund_id=$3,version=version+1 WHERE closure_id=$1 AND order_id=$2", id, o.ID, rid)
			}
		}
	} else {
		_, err = tx.Exec(ctx, `UPDATE closure_items SET contact=$3,contacted_by=$4,contacted_at=clock_timestamp(),version=version+1 WHERE closure_id=$1 AND order_id=$2`, id, o.ID, in.Contact, a.ID)
		if err == nil {
			err = operationalEvent(ctx, tx, "order.closure_contact", o.ID, map[string]string{"closure_id": id, "contact": in.Contact})
		}
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 200, map[string]any{"order_id": o.ID, "version": version + 1})
}
