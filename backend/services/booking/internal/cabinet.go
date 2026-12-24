package booking

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

type visitorKey struct{}
type visitor struct {
	ID      string `json:"id"`
	Contact string `json:"contact"`
}

func visitorFrom(ctx context.Context) visitor { v, _ := ctx.Value(visitorKey{}).(visitor); return v }

var missingOrder = platform.Err(404, "not_found", "Заказ не найден")

func (s *Service) cabinetRoutes(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(s.requireVisitor, platform.RequireIdempotency(s.Config.InternalKey))
		r.Post("/api/v1/cabinet/orders", s.create)
		r.Post("/api/v1/cabinet/orders/{orderID}/attach", s.attach)
		r.Post("/api/v1/cabinet/orders/{orderID}/mail", s.resendMail)
		r.Post("/api/v1/cabinet/orders/{orderID}/repeat-quote", s.repeatQuote)
		for _, list := range []string{"orders", "visits", "tickets", "payments", "refunds"} {
			r.Get("/api/v1/cabinet/"+list, s.cabinetList)
		}
	})
}

// Guest retries retain the original response shape even after attachment.
// A cabinet create has its own idempotency namespace and never returns a capability.
func (s *Service) createdResponse(o Order, owner string) map[string]any {
	result := map[string]any{"order": o}
	if owner == "" {
		result["order_token"] = capability(o.ID, s.Config.OrderKey, "order")
	}
	return result
}

func authorizeRequest(ctx context.Context, o Order, token string) error {
	if id := visitorFrom(ctx).ID; id != "" {
		if id == o.VisitorID && o.BookingSource == "web" && o.ServerTime.Before(o.AccessExpiresAt) {
			return nil
		}
		return missingOrder
	}
	return authorize(o, token)
}

func (s *Service) optionalVisitor(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := platform.Bearer(r)
		internal := strings.HasPrefix(r.URL.Path, "/internal/")
		if internal {
			token = r.Header.Get("X-Order-Token")
		}
		if !strings.HasPrefix(token, "v1.") {
			next.ServeHTTP(w, r)
			return
		}
		v, e := s.lookupVisitor(r, token, "")
		if e != nil {
			// Payment maps missing order access to 404 and upstream failures to 503.
			if api, ok := e.(*platform.APIError); internal && ok && api.Status == 401 {
				e = missingOrder
			}
			platform.Fail(w, e)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), visitorKey{}, v)))
	})
}

func (s *Service) requireVisitor(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		v, e := s.lookupVisitor(r, platform.Bearer(r), "")
		if e != nil {
			platform.Fail(w, e)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), visitorKey{}, v)))
	})
}

func (s *Service) lookupVisitor(r *http.Request, token, proof string) (visitor, error) {
	var v visitor
	denied := platform.Err(401, "visitor_denied", "Требуется сеанс посетителя")
	if !strings.HasPrefix(token, "v1.") || len(token) != 67 {
		return v, denied
	}
	req, e := http.NewRequestWithContext(r.Context(), "GET", s.Config.IdentityURL+"/internal/visitor", nil)
	if e != nil {
		return v, e
	}
	req.Header.Set("X-Internal-Key", s.Config.InternalKey)
	req.Header.Set("Authorization", "Bearer "+token)
	if proof != "" {
		req.Header.Set("X-Contact-Proof", proof)
		req.Header.Set("X-Claim-Order", chi.URLParam(r, "orderID"))
	}
	unavailable := platform.Err(503, "identity_unavailable", "Не удалось проверить сеанс")
	res, e := platform.Client.Do(req)
	if e != nil {
		return v, unavailable
	}
	defer res.Body.Close()
	if res.StatusCode == 401 {
		return v, denied
	}
	if res.StatusCode != 200 || json.NewDecoder(res.Body).Decode(&v) != nil || uuid.Validate(v.ID) != nil {
		return v, unavailable
	}
	return v, nil
}

func (s *Service) cashCode(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var in struct {
		Checked bool `json:"purchase_verified" validate:"required"`
	}
	if e := platform.Decode(w, r, &in); e != nil {
		platform.Fail(w, e)
		return
	}
	ctx := r.Context()
	tx, _, o, e := s.lockedOrder(ctx, chi.URLParam(r, "orderID"), "", true)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer tx.Rollback(ctx)
	a := platform.CurrentAdmin(ctx)
	op, e := platform.LoadOperation(r, tx, "issue:"+a.ID+":"+o.ID, s.Config.InternalKey)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if o.BookingSource != "cashier" || o.Status != "confirmed" || o.VisitorID != "" || !o.ServerTime.Before(o.AccessExpiresAt) {
		platform.Fail(w, missingOrder)
		return
	}
	if prior := op.ReplayBody(); prior != nil {
		var saved struct {
			Code string `json:"claim_code"`
		}
		if e = json.Unmarshal(prior, &saved); e != nil {
			platform.Fail(w, e)
			return
		}
		var active bool
		e = tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM visitor_claims WHERE order_id=$1 AND digest=$2 AND expires_at>clock_timestamp())", o.ID, platform.Hash(saved.Code)).Scan(&active)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		if !active {
			platform.Fail(w, platform.Conflict("code_superseded", "Код привязки заменён"))
			return
		}
	}
	if op.Replay(w, r) {
		return
	}
	// One valid claim per pass, even when a replacement is issued for a different date.
	if _, e = tx.Exec(ctx, `DELETE FROM visitor_claims c USING orders o WHERE c.order_id=o.id
 AND o.pass_id=(SELECT pass_id FROM orders WHERE id=$1)`, o.ID); e != nil {
		platform.Fail(w, e)
		return
	}
	code := platform.RandomToken()[:24]
	var until time.Time
	e = tx.QueryRow(ctx, `INSERT INTO visitor_claims(order_id,digest,issued_by,expires_at) VALUES($1,$2,$3,least(clock_timestamp()+interval '10 minutes',$4::timestamptz))
 ON CONFLICT(order_id) DO UPDATE SET digest=excluded.digest,issued_by=excluded.issued_by,expires_at=excluded.expires_at RETURNING expires_at`, o.ID, platform.Hash(code), a.ID, o.AccessExpiresAt).Scan(&until)
	if e == nil {
		e = linkAction(tx, r, o.ID, "order.visitor_code")
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	op.BindOrder(o.ID, until)
	op.TTL = 10 * time.Minute
	op.Commit(w, r, 200, map[string]any{"claim_code": code, "expires_at": until, "contact_required": o.Buyer.Phone != ""})
}

func (s *Service) attach(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token string `json:"order_token"`
		Code  string `json:"claim_code"`
		Proof string `json:"proof" validate:"omitempty,hexadecimal,len=64"`
	}
	if e := platform.Decode(w, r, &in); e != nil {
		platform.Fail(w, e)
		return
	}
	ctx := r.Context()
	v := visitorFrom(ctx)
	number := chi.URLParam(r, "orderID")
	if !orderNumber.MatchString(number) {
		platform.Fail(w, missingOrder)
		return
	}
	id, e := s.resolveOrder(ctx, number)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer tx.Rollback(ctx)
	op, e := platform.LoadOperation(r, tx, "attach:"+v.ID+":"+id, s.Config.InternalKey)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if op.Replay(w, r) {
		return
	}
	if (in.Token == "") == (in.Code == "") {
		platform.Fail(w, platform.Bad("Укажите одно доказательство покупки"))
		return
	}
	if in.Proof != "" {
		verified, err := s.lookupVisitor(r, platform.Bearer(r), in.Proof)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		if verified.ID != v.ID {
			platform.Fail(w, missingOrder)
			return
		}
		v = verified
	}
	// Serialize pass claims with code issuance before taking individual order locks.
	if _, e = tx.Exec(ctx, `SELECT id FROM departments WHERE id=(SELECT department_id FROM orders WHERE id=$1 AND pass_id IS NOT NULL) FOR UPDATE`, id); e != nil {
		platform.Fail(w, e)
		return
	}
	o, e := getOrder(ctx, tx, id, true)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if o.VisitorID != "" || !o.ServerTime.Before(o.AccessExpiresAt) || o.ContactsPurgedAt != nil {
		platform.Fail(w, missingOrder)
		return
	}
	switch o.BookingSource {
	case "web":
		if authorize(o, in.Token) != nil || v.Contact == "" {
			platform.Fail(w, missingOrder)
			return
		}
	case "cashier":
		tag, err := tx.Exec(ctx, `DELETE FROM visitor_claims WHERE order_id=$1 AND digest=$2 AND expires_at>clock_timestamp()`, id, platform.Hash(in.Code))
		if err != nil {
			platform.Fail(w, err)
			return
		}
		if tag.RowsAffected() != 1 {
			platform.Fail(w, missingOrder)
			return
		}
	default:
		platform.Fail(w, missingOrder)
		return
	}
	tag, e := tx.Exec(ctx, `UPDATE orders SET visitor_id=$2 WHERE id=$1 AND visitor_id IS NULL AND coalesce(original_phone,buyer->>'phone','')=$3 AND access_expires_at>clock_timestamp()`, id, v.ID, v.Contact)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if tag.RowsAffected() != 1 {
		platform.Fail(w, missingOrder)
		return
	}
	// Pass membership is immutable. A matching phone alone never grants access
	// to any other sale. Expired and purged visits are not reactivated.
	_, e = tx.Exec(ctx, `WITH siblings AS (
 UPDATE orders SET visitor_id=$2
 WHERE pass_id=(SELECT pass_id FROM orders WHERE id=$1) AND id<>$1 AND visitor_id IS NULL
 AND booking_source='cashier' AND contacts_purged_at IS NULL AND access_expires_at>clock_timestamp()
 AND coalesce(original_phone,buyer->>'phone','')=$3
 RETURNING id)
 INSERT INTO order_history(order_id,action) SELECT id,'order.visitor_attached' FROM siblings
 UNION ALL SELECT $1::uuid,'order.visitor_attached'`, id, v.ID, v.Contact)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	op.BindOrder(o.ID, o.AccessExpiresAt)
	op.Commit(w, r, 200, map[string]bool{"ok": true})
}

func (s *Service) repeatQuote(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Start     time.Time `json:"starts_at" validate:"required"`
		End       time.Time `json:"ends_at" validate:"required"`
		Resources []string  `json:"resource_ids" validate:"omitempty,min=1,max=100,dive,max=100"`
	}
	if e := platform.Decode(w, r, &in); e != nil {
		platform.Fail(w, e)
		return
	}
	ctx := r.Context()
	id := chi.URLParam(r, "orderID")
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer tx.Rollback(ctx)
	o, e := getOrder(ctx, tx, id, false)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if o.VisitorID != visitorFrom(ctx).ID {
		platform.Fail(w, missingOrder)
		return
	}
	op, e := platform.LoadOperation(r, tx, "repeat:"+o.VisitorID+":"+o.ID, s.Config.InternalKey)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if op.Replay(w, r) {
		return
	}
	sel := o.Selection
	sel.StartsAt = in.Start.UTC()
	sel.EndsAt = in.End.UTC()
	if in.Resources != nil {
		sel.ResourceIDs = in.Resources
	}
	if platform.Validate.Struct(sel) != nil {
		platform.Fail(w, platform.Bad("Проверьте параметры посещения"))
		return
	}
	d, e := department(ctx, tx, sel.DepartmentID, false)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	now, e := nowDB(ctx, tx)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	q, e := webOrderQuote(ctx, tx, d, sel, now)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	op.Commit(w, r, 200, map[string]any{"selection": sel, "quote": q})
}

// Money is reported per confirmed movement. Gateway retries are not receipts.
var cabinetEvents = map[string]string{
	"orders":  `SELECT o.created_at AS at,'order' AS kind,o.amount_kopecks AS amount,0 AS seat,NULL::timestamptz AS exited,0::bigint AS withheld`,
	"tickets": `SELECT o.confirmed_at AS at,'ticket' AS kind,o.amount_kopecks AS amount,0 AS seat,NULL::timestamptz AS exited,0::bigint AS withheld WHERE o.status='confirmed' AND o.ticket_hash IS NOT NULL AND ` + settledForEntry,
	"visits":  `SELECT entered_at AS at,'visit' AS kind,0 AS amount,seat_index AS seat,exited_at AS exited,0::bigint AS withheld FROM ticket_visits WHERE order_id=o.id`,
	"refunds": `SELECT created_at AS at,'refund' AS kind,amount_kopecks AS amount,0 AS seat,NULL::timestamptz AS exited,withheld_kopecks AS withheld FROM test_refunds WHERE order_id=o.id
 UNION ALL SELECT created_at,'move_refund',-difference,0,NULL,0 FROM move_adjustments WHERE order_id=o.id AND difference<0`,
	"payments": `SELECT o.confirmed_at AS at,CASE WHEN o.deposit_paid_kopecks>0 THEN 'deposit' ELSE 'ticket' END AS kind,
 coalesce(nullif(o.deposit_paid_kopecks,0),` + originalReceipt + `) AS amount,0 AS seat,NULL::timestamptz AS exited,0::bigint AS withheld WHERE o.status='confirmed'
 UNION ALL SELECT created_at,'move_charge',difference,0,NULL,0 FROM move_adjustments WHERE order_id=o.id AND difference>0
 UNION ALL SELECT o.balance_paid_at,'balance',o.amount_kopecks+o.move_refund_kopecks-o.move_paid_kopecks-o.deposit_paid_kopecks,0,NULL,0 WHERE o.balance_paid_at IS NOT NULL
 UNION ALL SELECT confirmed_at,'overtime',amount_kopecks,seat_index,NULL,0 FROM overtime_sales WHERE order_id=o.id`,
}

func (s *Service) cabinetList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, offset := 20, 0
	var e error
	if q.Has("limit") {
		limit, e = strconv.Atoi(q.Get("limit"))
	}
	if e == nil && q.Has("offset") {
		offset, e = strconv.Atoi(q.Get("offset"))
	}
	if e != nil || limit < 1 || limit > 100 || offset < 0 || offset > 1000000 {
		platform.Fail(w, platform.Bad("Проверьте параметры списка"))
		return
	}
	kind := strings.TrimPrefix(r.URL.Path, "/api/v1/cabinet/")
	if kind == "orders" && q.Has("passes") {
		if q.Get("passes") != "true" || q.Has("order_id") || q.Has("department_id") || q.Has("status") {
			platform.Fail(w, platform.Bad("Для абонементов доступны только параметры страницы"))
			return
		}
		s.passSchedule(w, r, limit, offset)
		return
	}
	args := []any{visitorFrom(r.Context()).ID, q.Get("status"), q.Get("department_id"), limit + 1, offset}
	// Keep the UUID column indexable even after PostgreSQL switches to a generic plan.
	orderFilter := ""
	if n := q.Get("order_id"); orderNumber.MatchString(n) {
		orderFilter = " AND o.order_number=$6::text::bigint"
		args = append(args, n)
	} else if q.Has("order_id") {
		id, err := uuid.Parse(q.Get("order_id"))
		if err != nil {
			platform.Fail(w, platform.Bad("Проверьте параметры списка"))
			return
		}
		orderFilter = " AND o.id=$6"
		args = append(args, id)
	}
	rows, e := s.DB.Query(r.Context(), `SELECT o.order_number::text,o.id::text,o.status,o.department_id,o.starts_at,o.ends_at,o.booking_source,o.version,
 x.at,x.kind,x.amount,x.seat,x.exited,x.withheld,o.ticket_generation,o.pass_id::text,(SELECT sale_number::text FROM extra_sales WHERE id=o.pass_id),coalesce(o.buyer->>'email','')<>'' AND o.contact_purge_at>clock_timestamp() AND o.ends_at>now(),
 coalesce(jsonb_array_length(o.selection->'resource_ids'),0)>0,
 o.access_expires_at>now() AND o.booking_source='web',
 o.ticket_expires_at>now() AND o.ticket_hash IS NOT NULL AND (cardinality(returned_seats)=0 OR cardinality(returned_seats)<jsonb_array_length(quote->'resources')) AND `+settledForEntry+`,
 o.ends_at>now() AND o.booking_source='web' AND o.status='confirmed' AND NOT EXISTS(SELECT FROM ticket_visits v WHERE v.order_id=o.id) AND `+ledgerMatches+`,
 o.status='held' AND o.pay_until>now(),o.status='confirmed' AND o.starts_at>now() AND o.cancellation_requested_at IS NULL AND cardinality(returned_seats)<jsonb_array_length(quote->'resources'),
 CASE WHEN o.status='confirmed' AND o.deposit_paid_kopecks>0 AND o.balance_paid_at IS NULL AND cardinality(returned_seats)=0
 THEN o.amount_kopecks-o.deposit_paid_kopecks ELSE 0 END, o.starts_at>now(),
 (SELECT (move_data->'offer'->>'difference_kopecks')::bigint FROM cashier_picks WHERE move_order=o.id AND expires_at>statement_timestamp())
 FROM orders o CROSS JOIN LATERAL (`+cabinetEvents[kind]+`) x
 WHERE o.visitor_id=$1 AND ($2='' OR o.status=$2) AND ($3='' OR o.department_id=$3)`+orderFilter+`
 ORDER BY x.at DESC,o.id,x.kind,x.seat LIMIT $4 OFFSET $5`, args...)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer rows.Close()
	items := []map[string]any{}
	more := false
	for rows.Next() {
		if len(items) == limit {
			more = true
			break
		}
		var id, status, dep, source, event string
		var start, end, at time.Time
		var exited *time.Time
		var version, amount, due, withheld int64
		var moveDue *int64
		var seat, generation int
		var passID, sale *string
		var hasEmail bool
		var web, cancel, future, unused, repeat bool
		var ticket, pay *bool
		var number string
		e = rows.Scan(&number, &id, &status, &dep, &start, &end, &source, &version, &at, &event, &amount, &seat, &exited, &withheld, &generation, &passID, &sale, &hasEmail, &repeat, &web, &ticket, &unused, &pay, &cancel, &due, &future, &moveDue)
		if e != nil {
			platform.Fail(w, e)
			return
		}
		item := map[string]any{"order_number": number, "order_id": id, "status": status, "department_id": dep, "starts_at": start, "ends_at": end, "booking_source": source, "version": version, "at": at, "kind": event, "amount_kopecks": amount, "seat_index": seat}
		if hasEmail && s.mailEnabled() && kind == "tickets" && ticket != nil && *ticket {
			item["can_email_ticket"] = true
		}
		if passID != nil {
			item["pass_id"] = *passID
			item["sale_number"] = sale
		}
		if event == "refund" {
			item["withheld_kopecks"] = withheld
		}
		if exited != nil {
			item["exited_at"] = exited
		}
		actions := []string{}
		if repeat {
			actions = append(actions, "repeat_quote")
		}
		if web {
			actions = append(actions, "read")
			if unused && ticket != nil && *ticket {
				actions = append(actions, "reissue_ticket", "share_pass")
			}
			if status == "draft" {
				actions = append(actions, "edit", "hold", "release")
			}
			if pay != nil && *pay {
				actions = append(actions, "pay", "release")
			}
			if cancel {
				actions = append(actions, "request_cancellation")
			}
			if moveDue != nil && kind == "orders" {
				item["move_due_kopecks"] = *moveDue
				actions = append(actions, "pay_move")
			}
			if due > 0 && kind == "orders" {
				item["balance_due_kopecks"] = due
				item["deposit_paid_kopecks"] = amount - due
			}
			if due > 0 && future {
				actions = append(actions, "pay_balance")
			}
		}
		if kind == "tickets" && status == "confirmed" && ticket != nil && *ticket {
			item["ticket_url"] = s.Config.PublicURL + "/api/v1/tickets/" + s.ticketToken(id, generation)
			actions = append(actions, "ticket")
		}
		item["actions"] = actions
		items = append(items, item)
	}
	if e = rows.Err(); e != nil {
		platform.Fail(w, e)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "has_more": more})
}

// Page by purchase, never by visit. Check ownership on both sides of the
// join because some tickets of the same sale may no longer be linked.
func (s *Service) passSchedule(w http.ResponseWriter, r *http.Request, limit, offset int) {
	rows, err := s.DB.Query(r.Context(), `WITH owned AS (
 SELECT pass_id, max(created_at) AS purchased FROM orders
 WHERE visitor_id=$1 AND pass_id IS NOT NULL GROUP BY pass_id
 ORDER BY purchased DESC,pass_id LIMIT $2 OFFSET $3
)
SELECT s.sale_number::text,o.pass_id::text,s.name,s.amount,o.order_number::text,o.id::text,o.status,o.department_id,o.starts_at,o.ends_at,o.version,
 o.created_at,o.amount_kopecks,coalesce(o.quote#>>'{resources,0,label}',''),
 CASE WHEN cardinality(o.returned_seats)>0 THEN 'returned'
 WHEN o.status<>'confirmed' THEN 'cancelled'
 WHEN EXISTS(SELECT FROM ticket_visits WHERE order_id=o.id AND exited_at IS NULL) THEN 'inside'
 WHEN EXISTS(SELECT FROM ticket_visits WHERE order_id=o.id) THEN 'visited'
 WHEN o.ends_at<=now() THEN 'past'
 WHEN o.ticket_hash IS NULL OR o.ticket_expires_at IS NULL OR o.ticket_expires_at<=now() THEN 'unavailable'
 ELSE 'upcoming' END
 FROM owned p JOIN orders o ON o.pass_id=p.pass_id JOIN extra_sales s ON s.id=p.pass_id
 WHERE o.visitor_id=$1 ORDER BY p.purchased DESC,p.pass_id,o.starts_at,o.id`, visitorFrom(r.Context()).ID, limit+1, offset)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer rows.Close()
	items := []map[string]any{}
	last := ""
	more := false
	for rows.Next() {
		var pass, name, id, status, dep, seat, state string
		var price, version, amount int64
		var start, end, created time.Time
		var number string
		var sale string
		if err = rows.Scan(&sale, &pass, &name, &price, &number, &id, &status, &dep, &start, &end, &version, &created, &amount, &seat, &state); err != nil {
			platform.Fail(w, err)
			return
		}
		if pass != last {
			if limit == 0 {
				more = true
				break
			}
			last = pass
			limit--
		}
		actions := []string{}
		if state == "upcoming" || state == "inside" {
			actions = append(actions, "ticket")
		}
		items = append(items, map[string]any{"sale_number": sale, "pass_id": pass, "pass_name": name, "pass_price_kopecks": price, "pass_seat": seat, "pass_state": state, "order_number": number, "order_id": id, "status": status, "department_id": dep, "starts_at": start, "ends_at": end, "version": version, "at": created, "amount_kopecks": amount, "kind": "order", "booking_source": "cashier", "seat_index": 0, "actions": actions})
	}
	if err = rows.Err(); err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items, "has_more": more})
}
