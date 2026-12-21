package payment

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sync"
	"time"

	"banya.local/backend/internal/acquiring"
	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

type Service struct {
	Accounts acquiring.Accounts
	DB       *pgxpool.Pool
	Config   platform.Config
	Redis    *redis.Client
}
type OrderContext struct {
	Move *struct {
		Amount  int64     `json:"difference_kopecks"`
		Hash    string    `json:"price_hash"`
		Expires time.Time `json:"expires_at"`
	} `json:"pending_move"`
	Deposit   int64           `json:"deposit_kopecks"`
	Due       int64           `json:"balance_due_kopecks"`
	StartsAt  time.Time       `json:"starts_at"`
	Bath      int             `json:"bath_id"`
	Lines     json.RawMessage `json:"lines"`
	ID        string          `json:"id"`
	Status    string          `json:"status"`
	Amount    int64           `json:"amount_kopecks"`
	Currency  string          `json:"currency"`
	PriceHash string          `json:"price_hash"`
	ExpiresAt *time.Time      `json:"expires_at"`
}
type Attempt struct {
	Part        string    `json:"part,omitempty"`
	Provider    string    `json:"provider"`
	FormURL     string    `json:"payment_url,omitempty"`
	Refunded    int64     `json:"bank_refunded_kopecks,omitempty"`
	Target      int64     `json:"refund_target_kopecks,omitempty"`
	ID          string    `json:"id"`
	OrderID     string    `json:"order_id"`
	Amount      int64     `json:"amount_kopecks"`
	Currency    string    `json:"currency"`
	Outcome     string    `json:"outcome"`
	Status      string    `json:"status"`
	Reason      string    `json:"reason"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
	RequestHash string    `json:"-"`
}

const columns = "id::text,order_id::text,amount_kopecks,currency,outcome,status,reason,created_at,updated_at,request_hash,provider,coalesce(case when status='pending' and outcome='unknown' and deadline>clock_timestamp() then form_url end,''),bank_refunded,refund_target,part"

func scan(row pgx.Row) (Attempt, error) {
	var a Attempt
	e := row.Scan(&a.ID, &a.OrderID, &a.Amount, &a.Currency, &a.Outcome, &a.Status, &a.Reason, &a.CreatedAt, &a.UpdatedAt, &a.RequestHash, &a.Provider, &a.FormURL, &a.Refunded, &a.Target, &a.Part)
	return a, e
}
func (s *Service) order(r *http.Request) (OrderContext, error) {
	var o OrderContext
	id := chi.URLParam(r, "orderID")
	parsed, parseErr := uuid.Parse(id)
	if parseErr != nil {
		return o, platform.Err(404, "not_found", "Заказ не найден")
	}
	id = parsed.String()
	// #nosec G704 -- The URL base is trusted startup configuration; only a canonical UUID is appended.
	req, e := http.NewRequestWithContext(r.Context(), http.MethodGet, s.Config.BookingURL+"/internal/orders/"+id+"/payment-context", nil)
	if e != nil {
		return o, e
	}
	req.Header.Set("X-Internal-Key", s.Config.InternalKey)
	req.Header.Set("X-Order-Token", platform.Bearer(r))
	// #nosec G704 -- Same validated, fixed-host internal request; redirects are disabled.
	res, e := platform.Client.Do(req)
	if e != nil {
		return o, platform.Err(503, "booking_unavailable", "Сервис бронирования недоступен")
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != 200 {
		if res.StatusCode == 404 {
			return o, platform.Err(404, "not_found", "Заказ не найден")
		}
		return o, platform.Err(503, "booking_unavailable", "Не удалось проверить заказ")
	}
	e = json.NewDecoder(io.LimitReader(res.Body, 16384)).Decode(&o)
	return o, e
}
func (s *Service) Routes(r chi.Router) {
	r.Get("/api/v1/acquiring/callback", s.callback)
	r.With(platform.AdminOnly(s.Config)).Get("/api/v1/admin/reports/acquiring", s.reconciliation)
	r.Group(func(r chi.Router) {
		r.Use(platform.Internal(s.Config.InternalKey))
		r.Post("/internal/order-payment-summaries", s.summaries)
		r.Post("/internal/payment-ledger", s.ledger)
		r.Post("/internal/payment-history", s.internalHistory)
	})
	r.With(platform.RequireIdempotency(s.Config.InternalKey)).Post("/api/v1/orders/{orderID}/payments", s.create)
	r.Get("/api/v1/orders/{orderID}/payments/{paymentID}", s.read)
	r.Get("/api/v1/orders/{orderID}/payments", func(w http.ResponseWriter, r *http.Request) { s.listAttempts(w, r, false) })
	r.With(platform.AdminOnly(s.Config)).Get("/api/v1/admin/orders/{orderID}/payments", func(w http.ResponseWriter, r *http.Request) { s.listAttempts(w, r, true) })

}
func (s *Service) create(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Amount    int64  `json:"amount_kopecks" validate:"required,gt=0"`
		Currency  string `json:"currency" validate:"required,eq=RUB"`
		PriceHash string `json:"price_hash" validate:"required,len=64"`
		Part      string `json:"part,omitempty" validate:"omitempty,oneof=full deposit balance move"`
		Outcome   string `json:"outcome" validate:"omitempty,oneof=success declined"`
	}
	if e := platform.Decode(w, r, &in); e != nil {
		platform.Fail(w, e)
		return
	}
	key, e := platform.IdempotencyKey(r)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	o, e := s.order(r)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	body, _ := json.Marshal(in)
	hash := platform.KeyedHash(s.Config.InternalKey, string(body))
	key = platform.Hash(key)
	previous, e := scan(s.DB.QueryRow(r.Context(), "SELECT "+columns+" FROM attempts WHERE order_id=$1 AND idempotency_hash=$2", o.ID, key))
	if e == nil {
		if previous.RequestHash != hash {
			platform.Fail(w, platform.Conflict("idempotency_conflict", "Ключ уже использован с другим запросом"))
			return
		}
		platform.JSON(w, 200, previous)
		return
	}
	if !errors.Is(e, pgx.ErrNoRows) {
		platform.Fail(w, e)
		return
	}
	moveHash := ""
	expected, active := o.Amount, o.Status == "held"
	switch in.Part {
	case "":
		in.Part = "full"
	case "deposit":
		expected = o.Deposit
	case "move":
		active = o.Status == "confirmed" && o.Move != nil
		if active {
			expected, moveHash = o.Move.Amount, o.Move.Hash
			o.PriceHash, o.ExpiresAt = moveHash, &o.Move.Expires
		}
	case "balance":
		expected, active = o.Due, o.Status == "confirmed" && o.Due > 0
		// Do not lock retries for the entire time until the visit.
		deadline := time.Now().Add(10 * time.Minute)
		if o.StartsAt.Before(deadline) {
			deadline = o.StartsAt
		}
		o.ExpiresAt = &deadline
	}
	if !active || o.ExpiresAt == nil || !time.Now().Before(*o.ExpiresAt) {
		platform.Fail(w, platform.Conflict("order_inactive", "Этот этап оплаты недоступен или срок истёк"))
		return
	}
	if in.Amount != expected || in.Currency != o.Currency || in.PriceHash != o.PriceHash {
		platform.Fail(w, platform.Conflict("price_confirmation_required", "Подтвердите сумму выбранного платежа и price_hash заказа"))
		return
	}
	tx, e := s.DB.Begin(r.Context())
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	id := uuid.NewString()
	account, bank := s.Accounts[o.Bath]
	if o.Bath <= 0 {
		platform.Fail(w, platform.Err(503, "missing_bath", "Не определена баня заказа"))
		return
	}
	mode, outcome := "mock", in.Outcome
	if bank {
		mode = account.Mode
		outcome = "unknown"
		if in.Outcome != "" {
			platform.Fail(w, platform.Bad("Для банковской оплаты исключите outcome"))
			return
		}
	} else {
		var provider acquiring.Provider = acquiring.Mock{}
		reg, err := provider.Register(r.Context(), acquiring.Request{Outcome: in.Outcome})
		if err != nil {
			platform.Fail(w, platform.Bad("Укажите outcome для mock"))
			return
		}
		outcome = reg.Outcome
	}
	if _, e = tx.Exec(r.Context(), "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", o.ID); e != nil {
		platform.Fail(w, e)
		return
	}
	items := o.Lines
	if in.Part != "full" {
		// The original price lines describe the entire service, not either receipt.
		items, e = json.Marshal([]map[string]any{{"part": in.Part, "quantity": 1, "amount_kopecks": in.Amount}})
		if e != nil {
			platform.Fail(w, e)
			return
		}
	}
	result, e := tx.Exec(r.Context(), `INSERT INTO attempts(id,order_id,idempotency_hash,request_hash,amount_kopecks,currency,outcome,status,provider,bath_id,merchant,deadline,next_check,fiscal_items,part,move_hash)
 SELECT $1,$2::uuid,$3,$4,$5,$6,$7,'pending',$9,$10,$11,$8::timestamptz,case when $9<>'mock' then now() end,$12,$13,$15
 WHERE clock_timestamp()<$8 AND NOT EXISTS(SELECT FROM attempts WHERE order_id=$2 AND status IN ('pending','accepted') AND (provider<>'mock' OR $9<>'mock' OR part<>'full' OR $13<>'full')
 AND NOT ($13='move' AND status='accepted' AND provider=$9 AND merchant=$11 AND bath_id=$10 AND move_hash<>$15)
 AND NOT ($13='balance' AND part='deposit' AND status='accepted'))
 AND ($13<>'balance' OR EXISTS(SELECT FROM attempts WHERE order_id=$2 AND part='deposit' AND status='accepted'
 AND provider=$9 AND merchant=$11 AND bath_id=$10 AND refund_target=0 AND amount_kopecks=$14))
 AND ($13<>'move' OR EXISTS(SELECT FROM attempts WHERE order_id=$2 AND part IN ('full','balance') AND status='accepted' AND provider=$9 AND merchant=$11 AND bath_id=$10))
 ON CONFLICT DO NOTHING`, id, o.ID, key, hash, in.Amount, in.Currency, outcome, o.ExpiresAt, mode, o.Bath, account.User, items, in.Part, o.Deposit, moveHash)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	status := 202
	var a Attempt
	if result.RowsAffected() == 1 {
		if !bank {
			e = platform.Emit(r.Context(), tx, "payment.result", o.ID, platform.PaymentResult{MoveHash: moveHash, Part: in.Part, PaymentID: id, OrderID: o.ID, Amount: in.Amount, Currency: in.Currency, Outcome: outcome})
		}
		if e == nil {
			a, e = scan(tx.QueryRow(r.Context(), "SELECT "+columns+" FROM attempts WHERE id=$1", id))
		}
	} else {
		a, e = scan(tx.QueryRow(r.Context(), "SELECT "+columns+" FROM attempts WHERE order_id=$1 AND idempotency_hash=$2", o.ID, key))
		status = 200
		if errors.Is(e, pgx.ErrNoRows) {
			e = platform.Conflict("payment_in_progress", "Уже есть активная оплата или истекло время заказа")
		}
		if e == nil && a.RequestHash != hash {
			e = platform.Conflict("idempotency_conflict", "Ключ уже использован с другим запросом")
		}
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		platform.Fail(w, e)
		return
	}
	platform.JSON(w, status, a)
}
func (s *Service) read(w http.ResponseWriter, r *http.Request) {
	o, e := s.order(r)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	id := chi.URLParam(r, "paymentID")
	if uuid.Validate(id) != nil {
		platform.Fail(w, platform.Err(404, "not_found", "Попытка не найдена"))
		return
	}
	a, e := scan(s.DB.QueryRow(r.Context(), "SELECT "+columns+" FROM attempts WHERE id=$1 AND order_id=$2", id, o.ID))
	if errors.Is(e, pgx.ErrNoRows) {
		platform.Fail(w, platform.Err(404, "not_found", "Попытка не найдена"))
		return
	}
	if e != nil {
		platform.Fail(w, e)
		return
	}
	platform.JSON(w, 200, a)
}
func (s *Service) HandleEvent(ctx context.Context, e platform.Event) error {
	if e.Type == "booking.web_refund" {
		return s.refundEvent(ctx, e)
	}
	if e.Type != "booking.payment_processed" {
		return nil
	}
	var d platform.PaymentProcessed
	if err := json.Unmarshal(e.Data, &d); err != nil {
		return err
	}
	if uuid.Validate(d.PaymentID) != nil || uuid.Validate(d.OrderID) != nil || (e.AggregateID != "" && e.AggregateID != d.OrderID) || (d.Status != "accepted" && d.Status != "declined" && d.Status != "rejected") {
		return errors.New("invalid payment decision")
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	fresh, err := platform.Inbox(ctx, tx, e.ID)
	if err != nil {
		return err
	}
	if !fresh {
		return tx.Commit(ctx)
	}
	// A decision must agree with the bank outcome. Only an identical terminal
	// decision is a harmless duplicate. Roll back the inbox marker otherwise.
	res, err := tx.Exec(ctx, `UPDATE attempts SET status=$2,reason=$3,updated_at=clock_timestamp(),
 refund_target=CASE WHEN $2='rejected' AND provider<>'mock' AND outcome='success' THEN amount_kopecks ELSE refund_target END,
 next_check=CASE WHEN $2='rejected' AND provider<>'mock' AND outcome='success' THEN now() ELSE next_check END
 WHERE id=$1 AND order_id=$4 AND status='pending' AND outcome<>'unknown'
 AND ($2='rejected' OR ($2='accepted' AND outcome='success') OR ($2='declined' AND outcome='declined'))`,
		d.PaymentID, d.Status, d.Reason, d.OrderID)
	if err != nil {
		return err
	}
	if res.RowsAffected() == 0 {
		var same bool
		err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM attempts WHERE id=$1 AND order_id=$2 AND status=$3 AND reason=$4)`, d.PaymentID, d.OrderID, d.Status, d.Reason).Scan(&same)
		if err != nil {
			return err
		}
		if !same {
			return errors.New("payment decision missing prerequisite or conflicts with attempt")
		}
	}
	return tx.Commit(ctx)
}
func Start(ctx context.Context) error {
	c, e := platform.Load("payment")
	if e != nil {
		return e
	}
	db, e := platform.DB(ctx, c.DatabaseURL)
	if e != nil {
		return fmt.Errorf("database unavailable")
	}
	defer db.Close()
	rc, e := platform.Redis(c.RedisURL)
	if e != nil {
		return e
	}
	defer func() { _ = rc.Close() }()
	accounts, e := acquiring.Load(os.Getenv("ACQUIRING_FILE"), false)
	if e != nil {
		return e
	}
	s := &Service{Accounts: accounts, DB: db, Config: c, Redis: rc}
	work, stop := context.WithCancel(ctx)
	var wg sync.WaitGroup
	defer func() { stop(); wg.Wait() }()
	wg.Add(3)
	if len(accounts) > 0 {
		wg.Add(1)
		go func() { defer wg.Done(); s.worker(work) }()
	}
	go func() { defer wg.Done(); platform.RunPublisher(work, db, c) }()
	go func() { defer wg.Done(); platform.RunConsumer(work, c, "payment.v1", s.HandleEvent) }()
	go func() { defer wg.Done(); platform.RunDeliveryCleanup(work, db, c) }()
	r := platform.Router(c, db, rc)
	s.Routes(r)
	return platform.Serve(ctx, c.Addr, r)
}
