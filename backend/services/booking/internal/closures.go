package booking

import (
	"context"
	"crypto/sha256"
	"net/http"
	"slices"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type closureWindow struct {
	Bath       int32     `json:"bath_id" validate:"min=1"`
	Department string    `json:"department_id,omitempty" validate:"max=80"`
	Resource   string    `json:"resource_id,omitempty" validate:"max=100"`
	Mode       string    `json:"mode" validate:"required,oneof=pause cancel session"`
	Start      time.Time `json:"starts_at" validate:"required"`
	End        time.Time `json:"ends_at" validate:"required"`
	Reason     string    `json:"public_reason" validate:"required,max=300"`
}
type impact struct {
	Number     string    `json:"order_number,omitempty"`
	ID         string    `json:"order_id"`
	Department string    `json:"department_id"`
	Version    int64     `json:"version"`
	Start      time.Time `json:"starts_at"`
	State      string    `json:"state"`
	Method     string    `json:"method"`
	Seats      []int     `json:"seat_indices"`
	Amount     int64     `json:"refund_kopecks"`
	Inside     int       `json:"inside_guests"`
	order      Order
}
type closurePlan struct {
	Items  []impact `json:"items"`
	Total  int64    `json:"refund_kopecks"`
	Web    int64    `json:"web_kopecks"`
	Desk   int64    `json:"desk_kopecks"`
	Inside int      `json:"inside_guests"`
	Hash   string   `json:"preview_hash"`
}

func checkClosure(ctx context.Context, db queryer, id string, start, end time.Time, resources []string) error {
	var closed bool
	err := db.QueryRow(ctx, `SELECT EXISTS(SELECT FROM closures c JOIN departments d ON d.bath_id=c.bath_id
 WHERE d.id=$1 AND (c.department_id IS NULL OR c.department_id=d.id) AND (c.resource_id IS NULL OR c.resource_id=ANY($4::text[]))
 AND c.resumed_at IS NULL AND c.starts_at<$3 AND c.ends_at>$2)`, id, start, end, resources).Scan(&closed)
	if err == nil && closed {
		return platform.Conflict("sales_closed", "Продажи на выбранное время приостановлены")
	}
	return err
}
func checkPendingClosure(ctx context.Context, db queryer, id string) error {
	var pending bool
	err := db.QueryRow(ctx, "SELECT EXISTS(SELECT FROM closure_items WHERE order_id=$1 AND state='desk_due')", id).Scan(&pending)
	if err == nil && pending {
		return platform.Conflict("closure_refund_due", "Сначала завершите возврат за отмену по инициативе бани")
	}
	return err
}
func missingClosure() error {
	return platform.Err(404, "not_found", "Закрытие или объект не найдены")
}

func (c closureWindow) validateScope(ctx context.Context, tx pgx.Tx, lock bool) error {
	if !platform.CurrentAdmin(ctx).CanAccessBath(c.Bath) {
		return missingClosure()
	}
	if !validBlockPeriod(c.Start, c.End) || !platform.SafeText(c.Reason, 3, 300, false) || c.Department == "" && (c.Resource != "" || c.Mode == "session") {
		return platform.Bad("Проверьте границы периода, объект и публичную причину")
	}
	now, err := nowDB(ctx, tx)
	if err != nil {
		return err
	}
	if !c.End.After(now) {
		return platform.Bad("Период уже завершён")
	}
	q := "SELECT id FROM departments WHERE bath_id=$1 AND ($2='' OR id=$2) ORDER BY id"
	if lock {
		q += " FOR UPDATE"
	}
	rows, err := tx.Query(ctx, q, c.Bath, c.Department)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	if len(ids) == 0 {
		return missingClosure()
	}
	if c.Resource != "" {
		var ok bool
		err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM resources WHERE id=$1 AND department_id=$2)", c.Resource, c.Department).Scan(&ok)
		if err != nil {
			return err
		}
		if !ok {
			return missingClosure()
		}
	}
	if c.Mode == "session" {
		d, err := department(ctx, tx, c.Department, false)
		if err != nil {
			return err
		}
		day := dayStart(c.Start)
		if d.Mode == "session" {
			for _, slot := range slotsFor(d.Schedule, day) {
				a, _ := minute(slot.Start)
				b, _ := minute(slot.End)
				if c.Start.Equal(day.Add(time.Duration(a)*time.Minute)) && c.End.Equal(day.Add(time.Duration(b)*time.Minute)) {
					return nil
				}
			}
		}
		return platform.Bad("Укажите точные границы фиксированного сеанса")
	}
	return nil
}

// Keep each guardian and their minors together. Never refund a completed pass.
// A group admission (index zero) cannot be split after scanning.
func affectedSeats(o Order, resource string, exited []int, whole bool) ([]int, error) {
	if slices.Contains(exited, 0) {
		return nil, nil
	}
	if o.Quote.Mode == "info" {
		if len(o.Returned) > 0 {
			return nil, nil
		}
		return []int{1}, nil
	}
	owners := make([]int, len(o.Quote.Resources))
	target := 0
	for i, r := range o.Quote.Resources {
		if len(o.Quote.Groups) == 0 {
			owners[i] = i + 1
		}
		if resource != "" && resource == r.ID {
			target = i + 1
		}
	}
	for _, g := range o.Quote.Groups {
		for _, seat := range g.Seats {
			if seat < 1 || seat > len(owners) || owners[seat-1] != 0 || g.Guardian < 1 || g.Guardian > len(owners) {
				return nil, platform.Conflict("group_review", "Проверьте состав семейного билета")
			}
			owners[seat-1] = g.Guardian
		}
	}
	if resource != "" && target == 0 {
		return nil, platform.Conflict("allocation_mismatch", "Проверьте состав билета")
	}
	var seats []int
	for i, owner := range owners {
		if owner == 0 {
			return nil, platform.Conflict("group_review", "Проверьте состав семейного билета")
		}
		if slices.Contains(o.Returned, i+1) || slices.Contains(exited, owner) {
			continue
		}
		if target != 0 && !whole && owner != owners[target-1] {
			continue
		}
		seats = append(seats, i+1)
	}
	return seats, nil
}

func (c closureWindow) plan(ctx context.Context, tx pgx.Tx, lock bool) (closurePlan, error) {
	p := closurePlan{Items: []impact{}}
	if err := c.validateScope(ctx, tx, lock); err != nil {
		return p, err
	}
	if c.Mode != "pause" {
		// Lock the departments first and the orders in a stable order. Re-read visits
		// in a later statement after waiting for any concurrent scan to finish.
		q := `SELECT o.id::text FROM orders o JOIN departments d ON d.id=o.department_id
 WHERE d.bath_id=$1 AND ($2='' OR d.id=$2) AND o.starts_at<$4
 AND (o.ends_at>$3 AND o.ends_at>statement_timestamp() OR ($6 AND $3<=statement_timestamp() AND EXISTS(SELECT FROM ticket_visits v WHERE v.order_id=o.id AND exited_at IS NULL)))
 AND (o.status='confirmed' OR o.status='held' AND o.expires_at>statement_timestamp())
 AND ($5='' OR EXISTS(SELECT FROM allocations a WHERE a.order_id=o.id AND a.active AND a.resource_id=$5))
 AND (cardinality(o.returned_seats)=0 OR cardinality(o.returned_seats)<jsonb_array_length(o.quote->'resources'))
 ORDER BY o.id LIMIT 501`
		if lock {
			q += " FOR UPDATE OF o"
		}
		rows, err := tx.Query(ctx, q, c.Bath, c.Department, c.Start, c.End, c.Resource, c.Mode != "session")
		if err != nil {
			return p, err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return p, err
		}
		if len(ids) > 500 {
			return p, platform.Conflict("closure_limit", "Сначала остановите продажи, затем разделите отмену по отделениям или времени")
		}
		if len(ids) > 0 {
			rows, err = tx.Query(ctx, `SELECT `+orderColumns+` FROM orders WHERE id=ANY($1::uuid[]) ORDER BY id`, ids)
			if err != nil {
				return p, err
			}
			orders, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Order, error) { return scanOrder(r) })
			if err != nil {
				return p, err
			}
			type activity struct {
				ID     string
				Exited []int
				Inside []struct {
					Seat   int
					Guests int
				}
				Whole, Ledger bool
			}
			rows, err = tx.Query(ctx, `SELECT o.id::text,
 ARRAY(SELECT seat_index FROM ticket_visits WHERE order_id=o.id AND exited_at IS NOT NULL),
 coalesce((SELECT jsonb_agg(jsonb_build_object('seat',v.seat_index,'guests',`+visitGuestCount+`)) FROM ticket_visits v WHERE v.order_id=o.id AND exited_at IS NULL),'[]'::jsonb),
 EXISTS(SELECT FROM ticket_visits WHERE order_id=o.id AND seat_index=0),
 `+ledgerMatches+`
 FROM orders o WHERE o.id=ANY($1::uuid[]) ORDER BY o.id`, ids)
			if err != nil {
				return p, err
			}
			activityRows, err := pgx.CollectRows(rows, pgx.RowToStructByPos[activity])
			if err != nil {
				return p, err
			}
			if len(activityRows) != len(orders) {
				return p, changedClosure()
			}
			for i, o := range orders {
				a := activityRows[i]
				if a.ID != o.ID {
					return p, changedClosure()
				}
				if c.Mode == "session" && (!o.Selection.StartsAt.Equal(c.Start) || !o.Selection.EndsAt.Equal(c.End)) {
					return p, platform.Conflict("session_changed", "Заказы не совпадают с текущими границами сеанса")
				}
				item := impact{Number: o.Number, ID: o.ID, Department: o.DepartmentID, Version: o.Version, Start: o.Selection.StartsAt, State: "released", Method: "none", Seats: []int{}, order: o}
				if o.Status == "confirmed" && (o.BookingSource == "web" || o.BookingSource == "cashier") {
					if o.BookingSource == "web" && !a.Ledger {
						return p, platform.Conflict("payment_mismatch", "Перед отменой нужна сверка оплаты")
					}
					seats, e := affectedSeats(o, c.Resource, a.Exited, a.Whole)
					if e != nil {
						return p, e
					}
					if len(seats) == 0 {
						continue
					}
					item.Seats = seats
					for _, visit := range a.Inside {
						if visit.Seat == 0 || slices.Contains(seats, visit.Seat) {
							item.Inside += visit.Guests
						}
					}
					item.State = "desk_due"
					item.Method = o.TestTender
					if o.BookingSource == "web" {
						item.State = "web_queued"
						item.Method = "web"
					}
					o.Refunded += o.ClosureDue
					if o.Quote.Mode == "info" {
						item.Amount = o.received() - o.Refunded
					} else {
						v, e := calculateRefund(o, seats, o.ServerTime, true)
						if e != nil {
							return p, e
						}
						item.Amount = v.Amount
					}
					if item.Amount <= 0 || item.Amount > o.received()-o.Refunded {
						return p, platform.Conflict("payment_mismatch", "Проверьте сумму возврата")
					}
					if item.Method == "web" {
						p.Web += item.Amount
					} else {
						p.Desk += item.Amount
					}
					p.Total += item.Amount
				}
				p.Inside += item.Inside
				p.Items = append(p.Items, item)
			}
		}
	}
	p.Hash = platform.Hash(string(bytesJSON(c)) + string(bytesJSON(p)))
	return p, nil
}
func changedClosure() error {
	return platform.Conflict("closure_changed", "Список заказов или суммы изменились. Повторите предпросмотр")
}

func (s *Service) closurePreview(w http.ResponseWriter, r *http.Request) { s.applyClosure(w, r, false) }
func (s *Service) createClosure(w http.ResponseWriter, r *http.Request)  { s.applyClosure(w, r, true) }
func (s *Service) applyClosure(w http.ResponseWriter, r *http.Request, commit bool) {
	var in struct {
		closureWindow
		Hash string `json:"preview_hash" validate:"omitempty,len=64"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	in.Start = in.Start.UTC()
	in.End = in.End.UTC()
	in.Reason = strings.TrimSpace(in.Reason)
	if commit != (in.Hash != "") {
		platform.Fail(w, platform.Bad("Для подтверждения нужен preview_hash"))
		return
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	if !a.CanAccessBath(in.Bath) {
		platform.Fail(w, missingClosure())
		return
	}
	opts := pgx.TxOptions{}
	if !commit {
		opts.IsoLevel = pgx.RepeatableRead
		opts.AccessMode = pgx.ReadOnly
	}
	tx, err := s.DB.BeginTx(ctx, opts)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	var op *platform.Operation
	if commit {
		op, err = platform.LoadOperation(r, tx, "closure:"+a.ID, s.Config.InternalKey)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		if op.Replay(w, r) {
			return
		}
	}
	p, err := in.plan(ctx, tx, commit)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if !commit {
		platform.JSON(w, 200, p)
		return
	}
	if !platform.Equal(in.Hash, p.Hash) {
		platform.Fail(w, changedClosure())
		return
	}
	key, err := idempotency(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	id := uuid.NewHash(sha256.New(), uuid.NameSpaceOID, []byte("closure:"+a.ID+":"+key), 8).String()
	tag, err := tx.Exec(ctx, `INSERT INTO closures(id,bath_id,department_id,resource_id,mode,starts_at,ends_at,public_reason,actor_id)
 SELECT $1,$2,NULLIF($3,''),NULLIF($4,''),$5,$6,$7,$8,$9
 WHERE NOT EXISTS(SELECT FROM closures WHERE bath_id=$2 AND coalesce(department_id,'')=$3 AND coalesce(resource_id,'')=$4
 AND mode=$5 AND starts_at=$6 AND ends_at=$7 AND resumed_at IS NULL) ON CONFLICT DO NOTHING`, id, in.Bath, in.Department, in.Resource, in.Mode, in.Start, in.End, in.Reason, a.ID)
	if err == nil && tag.RowsAffected() != 1 {
		err = platform.Conflict("duplicate_closure", "Закрытие уже зарегистрировано")
	}
	if err == nil {
		for _, item := range p.Items {
			if err = cancelAffected(ctx, tx, id, item); err != nil {
				break
			}
		}
	}
	if err == nil {
		err = audit(ctx, tx, a, "closure.created", id, nil, in)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 201, map[string]any{"closure_id": id, "version": 1, "affected": len(p.Items), "refund_kopecks": p.Total})
}
