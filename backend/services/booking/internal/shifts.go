package booking

import (
	"context"
	"crypto/sha256"
	"net/http"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const overnightSQL = `(s.closed_at IS NULL AND s.opened_at < (date_trunc('day',statement_timestamp() AT TIME ZONE 'Asia/Yekaterinburg') AT TIME ZONE 'Asia/Yekaterinburg'))`

type cashShift struct {
	Number       string     `json:"shift_number"`
	Register     *int32     `json:"register_number,omitempty"`
	ID           string     `json:"id"`
	Bath         int32      `json:"bath_id"`
	Actor        string     `json:"actor_id"`
	Name         string     `json:"actor_name"`
	Opened       time.Time  `json:"opened_at"`
	Opening      int64      `json:"opening_kopecks"`
	Closed       *time.Time `json:"closed_at"`
	By           *string    `json:"closed_by"`
	Actual       *int64     `json:"actual_kopecks"`
	Comment      string     `json:"comment"`
	Version      int64      `json:"version"`
	Count        int64      `json:"count"`
	Cash         int64      `json:"cash_kopecks"`
	Card         int64      `json:"card_kopecks"`
	Expected     int64      `json:"expected_kopecks"`
	Difference   *int64     `json:"difference_kopecks"`
	Overnight    bool       `json:"open_since_previous_day"`
	CashExtras   int64      `json:"cash_extra_kopecks"`
	CardExtras   int64      `json:"card_extra_kopecks"`
	CashTickets  int64      `json:"cash_ticket_kopecks"`
	CardTickets  int64      `json:"card_ticket_kopecks"`
	CashOvertime int64      `json:"cash_overtime_kopecks"`
	CardOvertime int64      `json:"card_overtime_kopecks"`
	CashRefunds  int64      `json:"cash_refund_kopecks"`
	CardRefunds  int64      `json:"card_refund_kopecks"`
	Test         bool       `json:"test_mode"`
}

const shiftSQL = `SELECT s.shift_number::text,s.register_number,s.id::text,s.bath_id,s.actor_id::text,s.actor_name,s.opened_at,s.opening_kopecks,s.closed_at,s.closed_by::text,s.actual_kopecks,s.comment,s.version,
 t.n,t.cash,t.card,s.opening_kopecks+t.cash,s.actual_kopecks-s.opening_kopecks-t.cash,` + overnightSQL + `,
 t.cash_extra,t.card_extra,t.cash_ticket,t.card_ticket,t.cash_overtime,t.card_overtime,t.cash_refund,t.card_refund,true
 FROM cash_shifts s CROSS JOIN LATERAL (
 SELECT count(*) n,coalesce(sum(CASE WHEN kind='refund' THEN -amount_kopecks ELSE amount_kopecks END) FILTER(WHERE test_tender='cash'),0)::bigint cash,
 coalesce(sum(CASE WHEN kind='refund' THEN -amount_kopecks ELSE amount_kopecks END) FILTER(WHERE test_tender='card'),0)::bigint card,
 coalesce(sum(amount_kopecks) FILTER(WHERE kind='extra' AND test_tender='cash'),0)::bigint cash_extra,
 coalesce(sum(amount_kopecks) FILTER(WHERE kind='extra' AND test_tender='card'),0)::bigint card_extra,
 coalesce(sum(amount_kopecks) FILTER(WHERE kind='ticket' AND test_tender='cash'),0)::bigint cash_ticket,
 coalesce(sum(amount_kopecks) FILTER(WHERE kind='ticket' AND test_tender='card'),0)::bigint card_ticket,
 coalesce(sum(amount_kopecks) FILTER(WHERE kind='overtime' AND test_tender='cash'),0)::bigint cash_overtime,
 coalesce(sum(amount_kopecks) FILTER(WHERE kind='overtime' AND test_tender='card'),0)::bigint card_overtime,
 coalesce(sum(amount_kopecks) FILTER(WHERE kind='refund' AND test_tender='cash'),0)::bigint cash_refund,
 coalesce(sum(amount_kopecks) FILTER(WHERE kind='refund' AND test_tender='card'),0)::bigint card_refund
 FROM (SELECT ` + originalReceipt + ` AS amount_kopecks,test_tender,'ticket' kind FROM orders o WHERE shift_id=s.id AND status='confirmed' AND pass_id IS NULL
 UNION ALL SELECT amount,tender,'extra' FROM extra_sales WHERE shift_id=s.id
 UNION ALL SELECT abs(difference),method,CASE WHEN difference>0 THEN 'ticket' ELSE 'refund' END FROM move_adjustments WHERE shift_id=s.id
 UNION ALL SELECT amount_kopecks,test_tender,'overtime' FROM overtime_sales WHERE shift_id=s.id
 UNION ALL SELECT amount_kopecks,method,'refund' FROM test_refunds WHERE shift_id=s.id) sales) t
 WHERE (NOT $1::boolean OR s.bath_id=ANY($2::integer[])) AND ($3::text='' OR s.actor_id=NULLIF($3,'')::uuid) `

func shiftScope(a platform.Admin) []any {
	actor := ""
	if a.Role == "cashier" {
		actor = a.ID
	}
	return []any{a.RestrictedBaths(), a.BathIDs, actor}
}
func readShift(ctx context.Context, db queryer, id string) (cashShift, error) {
	if uuid.Validate(id) != nil {
		return cashShift{}, platform.Bad("Некорректный номер смены")
	}
	rows, err := db.Query(ctx, shiftSQL+" AND s.id=$4", append(shiftScope(platform.CurrentAdmin(ctx)), id)...)
	if err != nil {
		return cashShift{}, err
	}
	v, err := pgx.CollectOneRow(rows, pgx.RowToStructByPos[cashShift])
	if err == pgx.ErrNoRows {
		err = platform.Err(404, "not_found", "Смена не найдена")
	}
	return v, err
}
func (s *Service) shifts(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if id := chi.URLParam(r, "shiftID"); id != "" {
		v, e := readShift(ctx, s.DB, id)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		platform.JSON(w, 200, v)
		return
	}
	limit, offset, e := platform.Page(r)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	q := r.URL.Query()
	state := q.Get("status")
	actor := q.Get("actor_id")
	if actor != "" && uuid.Validate(actor) != nil {
		platform.Fail(w, platform.Bad("Некорректный actor_id"))
		return
	}
	bath, e := parseReportFilters(q)
	if e != nil || (state != "" && state != "open" && state != "closed" && state != "overnight" && state != "discrepancy") {
		platform.Fail(w, platform.Bad("Проверьте баню и статус смены"))
		return
	}
	rows, e := s.DB.Query(ctx, shiftSQL+` AND ($4::int IS NULL OR bath_id=$4) AND CASE $5::text
 WHEN 'open' THEN s.closed_at IS NULL WHEN 'closed' THEN s.closed_at IS NOT NULL
 WHEN 'overnight' THEN `+overnightSQL+`
 WHEN 'discrepancy' THEN s.closed_at IS NOT NULL AND s.actual_kopecks<>s.opening_kopecks+t.cash
 ELSE true END AND ($8::text='' OR s.actor_id=NULLIF($8,'')::uuid)
 ORDER BY opened_at DESC,id LIMIT $6 OFFSET $7`, append(shiftScope(platform.CurrentAdmin(ctx)), bath.bathID, state, limit, offset, actor)...)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	items, e := pgx.CollectRows(rows, pgx.RowToStructByPos[cashShift])
	if e != nil {
		platform.Fail(w, e)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "limit": limit, "offset": offset})
}

func (s *Service) mutateShift(w http.ResponseWriter, r *http.Request) {
	var open struct {
		Register *int32 `json:"register_number" validate:"omitempty,min=1,max=9999"`
		Bath     int32  `json:"bath_id" validate:"min=1"`
		Opening  *int64 `json:"opening_kopecks" validate:"required,min=0,max=1000000000000"`
	}
	var closeInput struct {
		Version int64  `json:"version" validate:"min=1"`
		Actual  *int64 `json:"actual_kopecks" validate:"required,min=0,max=1000000000000"`
		Comment string `json:"comment" validate:"max=500"`
	}
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	id := chi.URLParam(r, "shiftID")
	opening := id == ""
	if opening {
		if e := platform.Decode(w, r, &open); e != nil {
			platform.Fail(w, e)
			return
		}
		if !a.CanAccessBath(open.Bath) {
			platform.Fail(w, platform.Err(404, "not_found", "Баня не найдена"))
			return
		}
	} else {
		if e := platform.Decode(w, r, &closeInput); e != nil {
			platform.Fail(w, e)
			return
		}
		closeInput.Comment = strings.TrimSpace(closeInput.Comment)
		if !platform.SafeText(closeInput.Comment, 0, 500, true) {
			platform.Fail(w, platform.Bad("Некорректный комментарий"))
			return
		}
		if _, e := readShift(ctx, s.DB, id); e != nil {
			platform.Fail(w, e)
			return
		}
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	op, e := platform.LoadOperation(r, tx, "shift:"+a.ID, s.Config.InternalKey)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if op.Replay(w, r) {
		return
	}
	action, status := "shift.closed", 200
	if opening {
		action, status = "shift.opened", 201
		// Prevent a late retry from reopening a closed shift after receipt expiry.
		key, err := idempotency(r)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		id = uuid.NewHash(sha256.New(), uuid.NameSpaceOID, []byte("cash-shift:"+a.ID+":"+key), 8).String()
		tag, err := tx.Exec(ctx, `INSERT INTO cash_shifts(id,bath_id,actor_id,actor_name,opening_kopecks,register_number)
 SELECT $1,$2,$3,$4,$5,$6 WHERE EXISTS(SELECT FROM departments WHERE bath_id=$2 AND NOT archived) ON CONFLICT DO NOTHING`, id, open.Bath, a.ID, a.DisplayName, *open.Opening, open.Register)
		e = err
		if e == nil && tag.RowsAffected() != 1 {
			e = platform.Conflict("shift_unavailable", "Проверьте, нет ли открытой смены у вас или на указанной кассе, и доступность отделений")
		}
	} else {
		// Every sale updates this same row. Read totals in a fresh statement after waiting.
		_, e = tx.Exec(ctx, "SELECT id FROM cash_shifts WHERE id=$1 FOR UPDATE", id)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		current, err := readShift(ctx, tx, id)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		if current.Closed != nil || current.Version != closeInput.Version {
			platform.Fail(w, platform.Conflict("version_conflict", "Обновите итоги смены"))
			return
		}
		if current.Actor != a.ID && a.Role != "owner" {
			platform.Fail(w, platform.Err(403, "forbidden", "Чужую смену закрывает только владелец"))
			return
		}
		if (*closeInput.Actual != current.Expected || current.Actor != a.ID) && closeInput.Comment == "" {
			platform.Fail(w, platform.Bad("Укажите причину расхождения или закрытия чужой смены"))
			return
		}
		_, e = tx.Exec(ctx, "UPDATE cash_shifts SET closed_at=clock_timestamp(),closed_by=$2,actual_kopecks=$3,comment=$4,version=version+1 WHERE id=$1", id, a.ID, *closeInput.Actual, closeInput.Comment)
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	v, e := readShift(ctx, tx, id)
	if e == nil {
		e = audit(ctx, tx, a, action, id, nil, v)
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	op.Commit(w, r, status, v)
}

// A stale terminal cannot post to a subsequent shift.
func registerSale(ctx context.Context, tx pgx.Tx, id string, bath int) error {
	if uuid.Validate(id) != nil {
		return platform.Conflict("shift_required", "Выберите открытую смену")
	}
	tag, e := tx.Exec(ctx, "UPDATE cash_shifts SET version=version+1 WHERE id=$1 AND actor_id=$2 AND bath_id=$3 AND closed_at IS NULL", id, platform.CurrentAdmin(ctx).ID, bath)
	if e == nil && tag.RowsAffected() != 1 {
		return platform.Conflict("shift_required", "Проверьте смену, баню и кассира")
	}
	return e
}

func (s *Service) shiftSales(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	shift, e := readShift(ctx, s.DB, chi.URLParam(r, "shiftID"))
	if e != nil {
		platform.Fail(w, e)
		return
	}
	limit, offset, e := platform.Page(r)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	rows, e := s.DB.Query(ctx, `SELECT id::text AS order_id,order_number::text,'' AS sale_number,department_id,confirmed_at,test_tender,`+originalReceipt+` AS amount_kopecks,'ticket' AS kind,0 AS seat_index,'' AS item FROM orders o
 WHERE shift_id=$1 AND status='confirmed' AND pass_id IS NULL
 UNION ALL SELECT id::text,'',sale_number::text,department_id,sold_at,tender,amount,kind,0,name||' × '||quantity FROM extra_sales WHERE shift_id=$1
 UNION ALL SELECT o.id::text,o.order_number::text,'',o.department_id,x.created_at,x.method,x.difference,CASE WHEN x.difference>0 THEN 'move_charge' ELSE 'move_refund' END,0,''
 FROM move_adjustments x JOIN orders o ON o.id=x.order_id WHERE x.shift_id=$1
 UNION ALL SELECT o.id::text,o.order_number::text,'',o.department_id,x.confirmed_at,x.test_tender,x.amount_kopecks,'overtime',x.seat_index,''
 FROM overtime_sales x JOIN orders o ON o.id=x.order_id WHERE x.shift_id=$1
 UNION ALL SELECT o.id::text,o.order_number::text,'',o.department_id,x.created_at,x.method,-x.amount_kopecks,'refund',x.seat_indices[1],''
 FROM test_refunds x JOIN orders o ON o.id=x.order_id WHERE x.shift_id=$1 ORDER BY confirmed_at,order_id,kind,seat_index LIMIT $2 OFFSET $3`, shift.ID, limit, offset)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	items, e := pgx.CollectRows(rows, pgx.RowToMap)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "limit": limit, "offset": offset, "test_mode": true})
}
