package booking

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type product struct {
	ID      string `json:"id,omitempty" validate:"omitempty,uuid"`
	Kind    string `json:"kind" validate:"required,oneof=drink hygiene rental storage service pass"`
	Name    string `json:"name" validate:"required,max=80"`
	Price   int64  `json:"unit_kopecks" validate:"min=1,max=100000000"`
	Stock   *int   `json:"stock,omitempty" validate:"omitempty,min=0,max=1000000"`
	Active  bool   `json:"active"`
	Version int64  `json:"version" validate:"min=0"`
}

type extraRequest struct {
	Product  string       `json:"product_id" validate:"required,uuid"`
	Version  int64        `json:"version" validate:"min=1"`
	Quantity int          `json:"quantity" validate:"min=1,max=100"`
	Expected int64        `json:"expected_amount_kopecks" validate:"min=1"`
	Shift    string       `json:"shift_id" validate:"required,uuid"`
	Tender   string       `json:"test_tender" validate:"required,oneof=cash card"`
	Pass     *passRequest `json:"pass,omitempty"`
}
type extraReceipt struct {
	Number string      `json:"sale_number"`
	ID     string      `json:"id"`
	Amount int64       `json:"amount_kopecks"`
	Visits []passVisit `json:"visits"`
}

const productFields = "id::text,kind,name,price,stock,active,version"

func (s *Service) extras(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	dep := chi.URLParam(r, "departmentID")
	actor := platform.CurrentAdmin(ctx)
	if r.Method == "GET" {
		if strings.HasSuffix(r.URL.Path, "/issued") {
			limit, offset, err := platform.Page(r)
			if err != nil {
				platform.Fail(w, err)
				return
			}
			rows, err := s.DB.Query(ctx, `SELECT sale_number::text,id::text,name,kind,quantity,sold_at FROM extra_sales WHERE department_id=$1 AND kind IN ('rental','storage') AND returned_at IS NULL ORDER BY sold_at,id LIMIT $2 OFFSET $3`, dep, limit, offset)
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
			return
		}
		rows, err := s.DB.Query(ctx, "SELECT "+productFields+" FROM extra_products WHERE department_id=$1 ORDER BY active DESC,kind,name", dep)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[product])
		if err != nil {
			platform.Fail(w, err)
			return
		}
		platform.JSON(w, 200, map[string]any{"items": items})
		return
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	op, err := platform.LoadOperation(r, tx, "extras:"+actor.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	d, err := loadDepartment(ctx, tx, dep, true, true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	var out any
	action := "extras.product"
	status := 200
	switch {
	case r.Method == "PUT":
		var p product
		if err = platform.Decode(w, r, &p); err != nil {
			platform.Fail(w, err)
			return
		}
		out, err = saveProduct(ctx, tx, d, p)
	case strings.HasSuffix(r.URL.Path, "/return"):
		var in struct {
			ID string `json:"sale_id" validate:"required,uuid"`
		}
		if err = platform.Decode(w, r, &in); err != nil {
			platform.Fail(w, err)
			return
		}
		action = "extras.return"
		tag, e := tx.Exec(ctx, `WITH issued AS (UPDATE extra_sales SET returned_at=clock_timestamp()
 WHERE id=$1 AND department_id=$2 AND kind IN ('rental','storage') AND returned_at IS NULL RETURNING product_id,quantity)
 UPDATE extra_products p SET stock=stock+i.quantity,version=version+1 FROM issued i WHERE p.id=i.product_id`, in.ID, dep)
		err = e
		if err == nil && tag.RowsAffected() != 1 {
			err = platform.Conflict("already_returned", "Выдача не найдена или уже закрыта")
		}
		out = in
	default:
		var in extraRequest
		if err = platform.Decode(w, r, &in); err != nil {
			platform.Fail(w, err)
			return
		}
		action = "extras.sale"
		status = 201
		key, _ := platform.IdempotencyKey(r)
		out, err = s.sellExtra(ctx, tx, d, in, platform.Hash(actor.ID+":"+key))
	}
	if err == nil {
		details := out
		if receipt, ok := out.(extraReceipt); ok {
			details = map[string]any{"sale_id": receipt.ID, "amount_kopecks": receipt.Amount}
		}
		err = audit(ctx, tx, actor, action, d.ID, nil, details)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, status, out)
}

func saveProduct(ctx context.Context, tx pgx.Tx, d Department, p product) (product, error) {
	p.Name = strings.TrimSpace(p.Name)
	if !platform.SafeText(p.Name, 1, 80, false) || (p.Stock == nil) != (p.Kind == "pass" || p.Kind == "service") || (p.ID == "") != (p.Version == 0) {
		return p, platform.Bad("Проверьте название, остаток и версию позиции")
	}
	if p.Kind == "pass" && (d.Mode != "session" || p.Price < 31) {
		return p, platform.Bad("Абонемент доступен для зала с местами. Укажите цену от 31 копейки")
	}
	var duplicate bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM extra_products WHERE department_id=$1 AND lower(name)=lower($2) AND id::text<>$3)`, d.ID, p.Name, p.ID).Scan(&duplicate)
	if err != nil {
		return p, err
	}
	if duplicate {
		return p, platform.Conflict("duplicate_name", "Позиция с таким названием уже есть")
	}
	if p.ID == "" {
		p.ID = uuid.NewString()
		err = tx.QueryRow(ctx, `INSERT INTO extra_products(id,department_id,kind,name,price,stock,active) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING version`, p.ID, d.ID, p.Kind, p.Name, p.Price, p.Stock, p.Active).Scan(&p.Version)
	} else {
		err = tx.QueryRow(ctx, `UPDATE extra_products SET name=$4,price=$5,stock=$6,active=$7,version=version+1 WHERE id=$1 AND department_id=$2 AND version=$3 AND kind=$8 RETURNING version`, p.ID, d.ID, p.Version, p.Name, p.Price, p.Stock, p.Active, p.Kind).Scan(&p.Version)
		if err == pgx.ErrNoRows {
			return p, platform.Conflict("product_changed", "Позиция изменилась. Обновите справочник")
		}
	}
	return p, err
}

func (s *Service) sellExtra(ctx context.Context, tx pgx.Tx, d Department, in extraRequest, key string) (extraReceipt, error) {
	out := extraReceipt{ID: uuid.NewString(), Amount: in.Expected, Visits: []passVisit{}}
	rows, err := tx.Query(ctx, "SELECT "+productFields+" FROM extra_products WHERE id=$1 AND department_id=$2 FOR UPDATE", in.Product, d.ID)
	if err != nil {
		return out, err
	}
	p, err := pgx.CollectOneRow(rows, pgx.RowToStructByPos[product])
	if err == pgx.ErrNoRows {
		return out, platform.Bad("Позиция не найдена")
	}
	if err != nil {
		return out, err
	}
	if !p.Active || p.Version != in.Version || p.Price*int64(in.Quantity) != in.Expected {
		return out, platform.Conflict("product_changed", "Проверьте актуальную цену и остаток")
	}
	if (p.Kind == "pass") != (in.Pass != nil) || in.Pass != nil && in.Quantity != 1 {
		return out, platform.Bad("Проверьте параметры абонемента")
	}
	if err = s.ensureCatalogSale(ctx, d); err != nil {
		return out, err
	}
	if err = registerSale(ctx, tx, in.Shift, d.BathID); err != nil {
		return out, err
	}
	if p.Stock != nil {
		if *p.Stock < in.Quantity {
			return out, platform.Conflict("stock", "Недостаточно свободных единиц")
		}
		if _, err = tx.Exec(ctx, "UPDATE extra_products SET stock=stock-$2,version=version+1 WHERE id=$1", p.ID, in.Quantity); err != nil {
			return out, err
		}
	}
	err = tx.QueryRow(ctx, `INSERT INTO extra_sales(id,product_id,department_id,shift_id,kind,name,quantity,amount,tender,request_key)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(request_key) DO NOTHING RETURNING sale_number::text`, out.ID, p.ID, d.ID, in.Shift, p.Kind, p.Name, in.Quantity, in.Expected, in.Tender, key).Scan(&out.Number)
	if err == pgx.ErrNoRows {
		return out, platform.Conflict("duplicate_sale", "Проверьте предыдущую продажу")
	}
	if err != nil {
		return out, err
	}
	if in.Pass != nil {
		out.Visits, err = s.issuePass(ctx, tx, d, p, in, out.ID)
	}
	return out, err
}

type passRequest struct {
	Dates    []string `json:"dates" validate:"required,min=1,max=31,unique,dive,required"`
	Resource string   `json:"resource_id" validate:"required,max=100"`
	Start    string   `json:"start" validate:"required,len=5"`
	End      string   `json:"end" validate:"required,len=5"`
	Buyer    Buyer    `json:"buyer" validate:"required"`
}
type passVisit struct {
	Number string    `json:"order_number"`
	Order  string    `json:"order_id"`
	Start  time.Time `json:"starts_at"`
	Amount int64     `json:"amount_kopecks"`
	Ticket string    `json:"ticket_token"`
}

// A pass is paid once. Each visit receives an ordinary ticket with its
// allocated amount so admission, refunds and occupancy use the same orders.
func (s *Service) issuePass(ctx context.Context, tx pgx.Tx, d Department, p product, in extraRequest, saleID string) ([]passVisit, error) {
	pass := in.Pass
	start, err := minute(pass.Start)
	end, endErr := minute(pass.End)
	if err != nil || endErr != nil || end <= start || d.Mode != "session" || len(pass.Dates) < 1 || len(pass.Dates) > 31 {
		return nil, platform.Bad("Укажите даты и время сеанса")
	}
	buyer, err := normalizeBuyer(pass.Buyer)
	if err != nil {
		return nil, err
	}
	now, err := nowDB(ctx, tx)
	if err != nil {
		return nil, err
	}
	if err = requireSales(d, now); err != nil {
		return nil, err
	}
	if err = expireDepartment(ctx, tx, d.ID); err != nil {
		return nil, err
	}
	sort.Strings(pass.Dates)
	visits := make([]passVisit, 0, len(pass.Dates))
	count := int64(len(pass.Dates))
	for i, date := range pass.Dates {
		day, e := time.ParseInLocation(time.DateOnly, date, Location)
		if e != nil || date[:7] != pass.Dates[0][:7] || i > 0 && date == pass.Dates[i-1] {
			return nil, platform.Bad("Выберите разные даты в одном календарном месяце")
		}
		sel := Selection{DepartmentID: d.ID, ResourceIDs: []string{pass.Resource}, Guests: []Guest{{Age: 18, Count: 1}},
			StartsAt: day.Add(time.Duration(start) * time.Minute), EndsAt: day.Add(time.Duration(end) * time.Minute)}
		// Only the first session must be open for ordinary advance sales.
		if err = ValidateSelection(d, sel, now, i == 0); err != nil {
			return nil, err
		}
		if d.channelAt(sel.StartsAt) == "online" || hasOnlineSeat(d, sel.ResourceIDs) || d.pendingSeat(pass.Resource, sel.EndsAt) {
			return nil, platform.Conflict("pass_unavailable", "Кассовая продажа на "+date+" для этого места недоступна")
		}
		if err = checkClosure(ctx, tx, d.ID, sel.StartsAt, sel.EndsAt, sel.ResourceIDs); err != nil {
			return nil, err
		}
		if err = requireAvailableExcept(ctx, tx, d, sel, ""); err != nil {
			if conflict, ok := err.(*platform.APIError); ok && conflict.Code == "resource_unavailable" {
				return nil, platform.Conflict("pass_unavailable", "Место недоступно "+day.Format("02.01.2006")+". Измените дату или выберите другое место.")
			}
			return nil, err
		}
		resources, e := selectedResources(ctx, tx, d, sel)
		if e != nil {
			return nil, e
		}
		q, e := Calculate(d, sel, resources)
		if e != nil {
			return nil, e
		}
		q.Amount = p.Price / count
		if int64(i) < p.Price%count {
			q.Amount++
		}
		duration := end - start
		q.Lines = []PriceLine{{"Абонемент · " + p.Name, p.ID, duration, 1, q.Amount, q.Amount * int64(duration), int64(duration)}}
		q.Benefits = nil
		q.Preliminary = false
		q.PriceHash = ""
		q.PriceHash = platform.Hash(string(bytesJSON(q)))
		v := passVisit{Order: uuid.NewString(), Start: sel.StartsAt, Amount: q.Amount}
		v.Ticket = s.ticketToken(v.Order, 0)
		actor := platform.CurrentAdmin(ctx)
		_, err = tx.Exec(ctx, `INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,amount_kopecks,starts_at,ends_at,confirmed_at,ticket_hash,ticket_expires_at,access_expires_at,contact_purge_at,booking_source,staff_actor_id,test_tender,shift_id,pass_id)
 VALUES($1,$2,'confirmed','',$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp(),$11,$12,$12,$12,'cashier',$13,$14,$15,$16)`,
			v.Order, d.ID, platform.Hash(saleID+date), q.PriceHash, bytesJSON(sel), bytesJSON(buyer), bytesJSON(q), q.Amount, sel.StartsAt, sel.EndsAt, platform.Hash(v.Ticket), sel.EndsAt.AddDate(0, 0, 30), actor.ID, in.Tender, in.Shift, saleID)
		if err != nil {
			return nil, err
		}
		if err = allocateOrder(ctx, tx, d, v.Order, sel); err != nil {
			return nil, err
		}
		if err = recordStaffBooking(ctx, tx, v.Order, actor, "order.cashier_confirmed", "cashier", map[string]any{"pass_id": saleID, "amount_kopecks": v.Amount, "test_tender": in.Tender, "shift_id": in.Shift, "test_mode": true}); err != nil {
			return nil, err
		}
		if err = tx.QueryRow(ctx, "SELECT order_number::text FROM orders WHERE id=$1", v.Order).Scan(&v.Number); err != nil {
			return nil, err
		}
		visits = append(visits, v)
	}
	return visits, nil
}
