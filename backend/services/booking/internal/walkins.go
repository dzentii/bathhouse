package booking

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

const walkOccupiedSQL = `(SELECT coalesce(sum((g->>'count')::int),0) FROM orders o LEFT JOIN ticket_visits v ON v.order_id=o.id
 CROSS JOIN LATERAL jsonb_array_elements(o.selection->'guests') g
 WHERE o.department_id=$1 AND o.status='confirmed' AND cardinality(o.returned_seats)=0 AND v.exited_at IS NULL AND (o.ends_at>statement_timestamp() OR v.entered_at IS NOT NULL))`

// A nil child price preserves the original flat tariff for existing departments.
type walkPolicy struct {
	AgePolicy
	OvertimeRate
	ChildOvertime *int   `json:"child_overtime_kopecks,omitempty" validate:"omitempty,min=0,max=100000000"`
	Child         *int64 `json:"child_kopecks,omitempty" validate:"omitempty,min=0,max=100000000"`
	Version       int64  `json:"version" validate:"min=0"`
	Enabled       *bool  `json:"enabled" validate:"required"`
	Price         int64  `json:"unit_kopecks" validate:"min=1,max=100000000"`
	Duration      int    `json:"duration_minutes" validate:"min=1,max=1440"`
	Capacity      int    `json:"capacity" validate:"min=1,max=10000"`
}
type walkSale struct {
	Version  int64   `json:"version" validate:"min=1"`
	Shift    string  `json:"shift_id" validate:"required,uuid"`
	Tender   string  `json:"test_tender" validate:"required,oneof=cash card"`
	Guests   []Guest `json:"guests" validate:"required,min=1,max=100,dive"`
	Expected int64   `json:"expected_amount_kopecks" validate:"min=1"`
}

func (s *Service) publicWalkin(w http.ResponseWriter, r *http.Request) { s.walkinRequest(w, r, true) }
func (s *Service) walkins(w http.ResponseWriter, r *http.Request)      { s.walkinRequest(w, r, false) }
func (s *Service) walkinRequest(w http.ResponseWriter, r *http.Request, public bool) {
	ctx := r.Context()
	id := chi.URLParam(r, "infoID")
	if !platform.SafeText(id, 1, 80, false) || id == "." || id == ".." {
		platform.Fail(w, platform.Bad("Проверьте отделение"))
		return
	}
	req, e := http.NewRequestWithContext(ctx, http.MethodGet, s.Config.CatalogURL+"/internal/walkins/"+url.PathEscape(id), nil)
	var d platform.CatalogDepartment
	if e == nil {
		e = internalResponse(ctx, req, s.Config.InternalKey, &d)
	}
	if e != nil {
		var upstream *platform.APIError
		if !public && r.Method == http.MethodPost && errors.As(e, &upstream) && upstream.Status == 503 {
			s.recoverWalkin(w, r, id, e)
			return
		}
		platform.Fail(w, e)
		return
	}
	a := platform.CurrentAdmin(ctx)
	if d.ID != id || d.Mode != "info" || public && !d.Active || !public && !a.CanAccessBath(int32(d.BathID)) {
		platform.Fail(w, platform.Err(404, "not_found", "Отделение не найдено"))
		return
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var op *platform.Operation
	if r.Method != http.MethodGet {
		op, e = platform.LoadOperation(r, tx, "walkin:"+a.ID, s.Config.InternalKey)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		if op.Replay(w, r) {
			return
		}
		// Serialize capacity checks with a parallel sale, setup and catalog changes.
		if _, e = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", "catalog-projection:"+id); e != nil {
			platform.Fail(w, e)
			return
		}
	}
	var p walkPolicy
	var used int
	var now time.Time
	e = tx.QueryRow(ctx, `SELECT coalesce(p.version,0),coalesce(p.enabled,false),coalesce(p.unit_kopecks,0),coalesce(p.duration_minutes,0),coalesce(p.capacity,0),p.child_kopecks,p.child_overtime_kopecks,coalesce(p.child_from_age,3),coalesce(p.full_from_age,8),coalesce(p.max_minors_per_adult,0),coalesce(p.overtime_minutes,30),coalesce(p.overtime_kopecks,0),statement_timestamp(),
 `+walkOccupiedSQL+`
 FROM (SELECT 1) x LEFT JOIN walkin_policy p ON p.department_id=$1`, id).Scan(&p.Version, &p.Enabled, &p.Price, &p.Duration, &p.Capacity, &p.Child, &p.ChildOvertime, &p.ChildFrom, &p.FullFrom, &p.MaxMinors, &p.Minutes, &p.Rate, &now, &used)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if public && !*p.Enabled {
		platform.Fail(w, platform.Err(404, "not_found", "Продажа в кассе недоступна"))
		return
	}
	if r.Method == http.MethodPost {
		if _, e = tx.Exec(ctx, "SELECT id FROM departments WHERE id=$1 FOR UPDATE", id); e != nil {
			platform.Fail(w, e)
			return
		}
		now, e = nowDB(ctx, tx)
		if e != nil {
			platform.Fail(w, e)
			return
		}
	}
	if r.Method != http.MethodPut && *p.Enabled {
		e = checkClosure(ctx, tx, id, now, now.Add(time.Duration(p.Duration)*time.Minute), nil)
		if e != nil {
			if api, ok := e.(*platform.APIError); ok && api.Code == "sales_closed" && r.Method == http.MethodGet {
				d.Active = false
			} else {
				platform.Fail(w, e)
				return
			}
		}
	}
	if r.Method == http.MethodGet {
		available := max(0, p.Capacity-used)
		if !d.Active {
			available = 0
		}
		platform.JSON(w, 200, map[string]any{"policy": p, "active": d.Active, "occupied": used, "available": available, "test_mode": true})
		return
	}
	if r.Method == http.MethodPut {
		in := walkPolicy{AgePolicy: p.AgePolicy}
		if e = platform.Decode(w, r, &in); e != nil {
			platform.Fail(w, e)
			return
		}
		if e = in.AgePolicy.validate(); e != nil {
			platform.Fail(w, e)
			return
		}
		if in.ChildOvertime != nil && in.Child == nil {
			platform.Fail(w, platform.Bad("Для детской доплаты укажите детскую цену билета"))
			return
		}
		if in.Minutes == 0 {
			in.Minutes = 30
		}
		if in.Version != p.Version || in.Capacity < used {
			platform.Fail(w, platform.Conflict("version_conflict", "Проверьте версию и занятость отделения"))
			return
		}
		_, e = tx.Exec(ctx, `INSERT INTO departments(id,bath_id,bath_name,bath_address,name,mode,base_guests,max_guests,schedule,tariffs,archived,online_sales_enabled,sales_pause_reason,catalog_version)
 VALUES($1,$2,$3,$4,$5,'info',1,1,'{}','{}',$6,false,'Только касса',$7) ON CONFLICT(id) DO NOTHING`, id, d.BathID, d.BathName, d.BathAddress, d.Name, !d.Active, d.Version)
		if e == nil {
			e = tx.QueryRow(ctx, `INSERT INTO walkin_policy(department_id,enabled,unit_kopecks,duration_minutes,capacity,child_kopecks,overtime_minutes,overtime_kopecks,child_from_age,full_from_age,max_minors_per_adult,child_overtime_kopecks) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
 ON CONFLICT(department_id) DO UPDATE SET enabled=$2,unit_kopecks=$3,duration_minutes=$4,capacity=$5,child_kopecks=$6,overtime_minutes=$7,overtime_kopecks=$8,child_from_age=$9,full_from_age=$10,max_minors_per_adult=$11,child_overtime_kopecks=$12,version=walkin_policy.version+1 RETURNING version`, id, in.Enabled, in.Price, in.Duration, in.Capacity, in.Child, in.Minutes, in.Rate, in.ChildFrom, in.FullFrom, in.MaxMinors, in.ChildOvertime).Scan(&in.Version)
		}
		if e == nil {
			e = audit(ctx, tx, a, "walkin.configured", id, p, in)
		}
		if e != nil {
			platform.Fail(w, e)
			return
		}
		op.Commit(w, r, 200, in)
		return
	}
	var in walkSale
	if e = platform.Decode(w, r, &in); e != nil {
		platform.Fail(w, e)
		return
	}
	lines, count, amount := walkPrice(p, in.Guests)
	if !d.Active || !*p.Enabled || p.Version != in.Version || count+used > p.Capacity || count > 100 || amount != in.Expected {
		platform.Fail(w, platform.Conflict("walkin_unavailable", "Проверьте доступность, вместимость, тариф и сумму"))
		return
	}
	if e = registerSale(ctx, tx, in.Shift, d.BathID); e != nil {
		platform.Fail(w, e)
		return
	}
	// No client-provided start, reservation or resource identifiers.
	orderID := uuid.NewString()
	key, e := idempotency(r)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	end := now.Add(time.Duration(p.Duration) * time.Minute)
	sel := Selection{DepartmentID: id, ResourceIDs: []string{}, Guests: in.Guests, StartsAt: now, EndsAt: end}
	q := Quote{OvertimeRate: p.visitOvertime(in.Guests), DepartmentID: id, BathID: d.BathID, BathName: d.BathName, BathAddress: d.BathAddress, DepartmentName: d.Name, Mode: "info", StartsAt: now, EndsAt: end, Resources: []Resource{}, Guests: in.Guests, Amount: in.Expected, Currency: "RUB", TariffVersion: p.Version,
		Lines: lines}
	if p.Child != nil || p.MaxMinors > 0 {
		q.Ages = &p.AgePolicy
	}
	q.PriceHash = platform.Hash(string(bytesJSON(q)))
	ticket := capability(orderID, s.Config.TicketKey, "ticket")
	tag, e := tx.Exec(ctx, `INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,amount_kopecks,starts_at,ends_at,confirmed_at,ticket_hash,ticket_expires_at,access_expires_at,contact_purge_at,booking_source,staff_actor_id,test_tender,shift_id)
 VALUES($1,$2,'confirmed','',$3,$4,$5,'{}',$6,$7,$8,$9,$8,$10,$11,$11,$11,'cashier',$12,$13,$14) ON CONFLICT(idempotency_hash) DO NOTHING`,
		orderID, id, platform.Hash("walkin:"+a.ID+":"+key), platform.Hash(string(bytesJSON(in))), bytesJSON(sel), bytesJSON(q), q.Amount, now, end, platform.Hash(ticket), end.Add(30*24*time.Hour), a.ID, in.Tender, in.Shift)
	if e == nil && tag.RowsAffected() == 0 {
		e = platform.Conflict("duplicate_sale", "Проверьте прежнюю продажу")
	}
	if e == nil {
		e = recordStaffBooking(ctx, tx, orderID, a, "order.cashier_confirmed", "cashier", map[string]any{"test_mode": true, "amount_kopecks": q.Amount, "test_tender": in.Tender, "shift_id": in.Shift})
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	s.finishStaffBooking(w, r, op, orderID, 201)
}

// A committed sale may have lost its HTTP response just before a Catalog
// outage. Only replay the exact encrypted receipt after checking current
// permissions against both the sale snapshot and the local department.
func (s *Service) recoverWalkin(w http.ResponseWriter, r *http.Request, id string, unavailable error) {
	ctx := r.Context()
	a := platform.CurrentAdmin(ctx)
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	op, err := platform.LoadOperation(r, tx, "walkin:"+a.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	body := op.ReplayBody()
	if body == nil {
		platform.Fail(w, unavailable)
		return
	}
	var sale Order
	if err = json.Unmarshal(body, &sale); err != nil {
		platform.Fail(w, err)
		return
	}
	if !cashierOwns(a, sale) || sale.Status != "confirmed" || sale.DepartmentID != id || !a.CanAccessBath(int32(sale.Quote.BathID)) {
		platform.Fail(w, missingOrder)
		return
	}
	if err = checkDepartmentBath(ctx, tx, id); err != nil {
		platform.Fail(w, err)
		return
	}
	op.Replay(w, r)
}

// Freeze the group rate at sale. Older policies charge once per visit.
func (p walkPolicy) visitOvertime(guests []Guest) OvertimeRate {
	rate := p.OvertimeRate
	if p.ChildOvertime != nil {
		counts := p.AgePolicy.effective().count(guests)
		rate.Rate = counts.full*p.Rate + counts.child*(*p.ChildOvertime)
	}
	return rate
}

func walkPrice(p walkPolicy, guests []Guest) ([]PriceLine, int, int64) {
	ages := p.AgePolicy.effective()
	c := ages.count(guests)
	total := c.total()
	if !ages.accompanied(c) {
		return nil, total, 0
	}
	if p.Child == nil {
		c.full = total
	} else if c.adults == 0 {
		return nil, total, 0
	}
	var lines []PriceLine
	var sum int64
	add := func(label string, n int, price int64) {
		if n == 0 {
			return
		}
		lines = append(lines, PriceLine{Description: label, TariffID: "walkin", Count: n, Rate: price, Minutes: p.Duration, Numerator: 1, Denominator: 1})
		sum += int64(n) * price
	}
	add("Посещение без места", c.full, p.Price)
	if p.Child != nil {
		child, free := ages.labels()
		add(child, c.child, *p.Child)
		add(free, c.free, 0)
	}
	return lines, total, sum
}
