package booking

import (
	"net/http"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// The first started unit after the scheduled end is billable. A visit
// remains closed even if the terminal loses the response during payment.
func (s *Service) payOvertime(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Shift    string `json:"shift_id" validate:"required,uuid"`
		Index    int    `json:"seat_index" validate:"min=0,max=100"`
		Tender   string `json:"test_tender" validate:"required,oneof=card cash"`
		Expected int64  `json:"expected_amount_kopecks" validate:"min=1"`
	}
	if e := platform.Decode(w, r, &in); e != nil {
		platform.Fail(w, e)
		return
	}
	ctx := r.Context()
	id := chi.URLParam(r, "orderID")
	if uuid.Validate(id) != nil {
		platform.Fail(w, platform.Bad("Проверьте номер заказа"))
		return
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	a := platform.CurrentAdmin(ctx)
	op, e := platform.LoadOperation(r, tx, "overtime:"+a.ID, s.Config.InternalKey)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if op.Replay(w, r) {
		return
	}
	var v testVisit
	e = tx.QueryRow(ctx, visitsSQL+"WHERE v.order_id=$1 AND v.seat_index=$2 FOR UPDATE OF v", id, in.Index).Scan(&v.Revision, &v.SeatIndex, &v.ResourceID, &v.OrderID, &v.Department, &v.Bath, &v.Count, &v.Entered, &v.Exited, &v.End, &v.Overdue, &v.Fee, &v.Paid, &v.Test)
	if e == pgx.ErrNoRows || e == nil && !a.CanAccessBath(v.Bath) {
		e = platform.Err(404, "not_found", "Посещение не найдено")
	}
	if e == nil && (v.Exited == nil || v.Fee != in.Expected || v.Paid) {
		e = platform.Conflict("overtime_unavailable", "Проверьте выход, сумму и ранее внесённые доплаты")
	}
	if e == nil {
		e = registerSale(ctx, tx, in.Shift, int(v.Bath))
	}
	if e == nil {
		tag, err := tx.Exec(ctx, `INSERT INTO overtime_sales(order_id,seat_index,shift_id,test_tender,amount_kopecks) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, id, in.Index, in.Shift, in.Tender, v.Fee)
		e = err
		if e == nil && tag.RowsAffected() != 1 {
			e = platform.Conflict("overtime_unavailable", "Доплата уже внесена")
		}
	}
	if e == nil {
		e = operationalEvent(ctx, tx, "visit.overtime_paid", id, in)
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	v.Paid = true
	op.Commit(w, r, 200, v)
}
