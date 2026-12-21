package payment

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"banya.local/backend/internal/acquiring"
	"banya.local/backend/internal/platform"
	emulator "banya.local/backend/services/alfa-emulator"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
)

func paymentTestPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("BANK_TEST_DB")
	if dsn == "" {
		t.Skip("requires disposable postgres")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	schema := "bank_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	_, err = pool.Exec(ctx, "CREATE SCHEMA "+schema)
	require.NoError(t, err)
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE") })
	cfg := pool.Config()
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	cfg.MaxConns = 5
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	require.NoError(t, err)
	t.Cleanup(db.Close)
	files, err := filepath.Glob("../migrations/*.up.sql")
	require.NoError(t, err)
	for _, f := range files {
		b, e := os.ReadFile(f)
		require.NoError(t, e)
		_, e = db.Exec(ctx, string(b))
		require.NoError(t, e)
	}
	return db
}

func TestBankFlow(t *testing.T) {
	ctx := context.Background()
	db := paymentTestPool(t)
	account := acquiring.Account{User: "local-test", Mode: "alfa_emulator", Password: uuid.NewString(), Secret: uuid.NewString(), Organization: "Баня", Return: "http://127.0.0.1:14291/"}
	deadline := time.Now().Add(4 * time.Minute)
	o := OrderContext{ID: uuid.NewString(), Bath: 1, Status: "held", Currency: "RUB", Amount: 4123, PriceHash: strings.Repeat("a", 64), ExpiresAt: &deadline}
	booking := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Order-Token") != "valid" {
			w.WriteHeader(404)
			return
		}
		json.NewEncoder(w).Encode(o)
	}))
	defer booking.Close()
	s := Service{Accounts: acquiring.Accounts{1: account}, DB: db, Config: platform.Config{BookingURL: booking.URL, InternalKey: uuid.NewString()}}
	identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		actor := platform.Admin{ID: uuid.NewString(), Role: "accountant", BathIDs: []int32{1}}
		switch platform.Bearer(r) {
		case "other":
			actor.BathIDs = []int32{2}
		case "cash":
			actor.Role = "cashier"
		}
		json.NewEncoder(w).Encode(actor)
	}))
	defer identity.Close()
	s.Config.IdentityURL = identity.URL
	router := chi.NewRouter()
	s.Routes(router)
	report := func(token, query string, status int) []issue {
		w := httptest.NewRecorder()
		req := httptest.NewRequest("GET", "/api/v1/admin/reports/acquiring"+query, nil)
		req.Header.Set("Authorization", "Bearer "+token)
		router.ServeHTTP(w, req)
		require.Equal(t, status, w.Code)
		if status != 200 {
			return nil
		}
		require.NotContains(t, w.Body.String(), "payment_url")
		var page struct {
			Items []issue `json:"items"`
		}
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &page))
		return page.Items
	}
	payment := httptest.NewServer(router)
	defer payment.Close()
	gateway, err := emulator.New(s.Accounts, t.TempDir()+"/state", payment.URL+"/api/v1/acquiring/callback", "lost")
	require.NoError(t, err)
	bank := httptest.NewServer(gateway)
	defer bank.Close()
	provider := account.Client()
	provider.Origin = bank.URL
	create := func(key, extra string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/v1/orders/"+o.ID+"/payments", strings.NewReader(`{"amount_kopecks":4123,"currency":"RUB","price_hash":"`+o.PriceHash+`"`+extra+`}`))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer valid")
		r.Header.Set("X-Idempotency-Key", key)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		return w
	}
	require.Equal(t, 400, create(uuid.NewString(), `,"outcome":"success"`).Code)
	results := make(chan *httptest.ResponseRecorder, 4)
	for range 4 {
		go func() { results <- create(uuid.NewString(), "") }()
	}
	var a Attempt
	for range 4 {
		w := <-results
		if w.Code == 202 {
			require.Empty(t, a.ID)
			require.NoError(t, json.Unmarshal(w.Body.Bytes(), &a))
		} else {
			require.Equal(t, 409, w.Code, w.Body.String())
		}
	}
	require.NotEmpty(t, a.ID)
	require.Equal(t, "unknown", a.Outcome)
	step := func() {
		tx, e := db.Begin(ctx)
		require.NoError(t, e)
		defer tx.Rollback(ctx)
		j := job{id: a.ID, order: o.ID, amount: o.Amount, deadline: deadline}
		require.NoError(t, tx.QueryRow(ctx, "SELECT coalesce(bank_id,''),refund_target,bank_refunded,coalesce(refund_inflight,0),register_started FROM attempts WHERE id=$1 FOR UPDATE", a.ID).Scan(&j.bank, &j.target, &j.refunded, &j.inflight, &j.started))
		require.NoError(t, j.run(ctx, tx, provider))
	}
	count := func(want int) {
		var n int
		require.NoError(t, db.QueryRow(ctx, "SELECT count(*) FROM outbox").Scan(&n))
		require.Equal(t, want, n)
	}
	step()
	items := report("finance", "", 200)
	require.Len(t, items, 1)
	require.Equal(t, "registration_pending", items[0].Kind)
	report("cash", "", 403)
	report("other", "?bath_id=1", 404)
	require.Empty(t, report("other", "", 200))
	step()
	step()
	count(0)
	a, err = scan(db.QueryRow(ctx, "SELECT "+columns+" FROM attempts WHERE id=$1", a.ID))
	require.NoError(t, err)
	require.NotEmpty(t, a.FormURL)
	u, err := url.Parse(a.FormURL)
	require.NoError(t, err)
	v := url.Values{"orderNumber": {strings.ReplaceAll(a.ID, "-", "")}, "mdOrder": {filepath.Base(u.Path)}, "status": {"1"}, "operation": {"deposited"}}
	callback := func(want int) {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/v1/acquiring/callback?"+v.Encode(), nil))
		require.Equal(t, want, w.Code)
	}
	// Simulate a crash after a successful registration with a lost response.
	_, err = db.Exec(ctx, "UPDATE attempts SET register_started=true,bank_id=NULL,form_url=NULL WHERE id=$1", a.ID)
	require.NoError(t, err)
	step()
	var recovered string
	require.NoError(t, db.QueryRow(ctx, "SELECT bank_id FROM attempts WHERE id=$1", a.ID).Scan(&recovered))
	require.Equal(t, filepath.Base(u.Path), recovered)
	count(0)
	items = report("finance", "", 200)
	require.Len(t, items, 1)
	require.Equal(t, "missing_link", items[0].Kind)
	callback(403)
	v.Set("checksum", acquiring.Signature(v, account.Secret))
	// Even a correctly signed notification cannot enable local callbacks.
	local := account
	local.LocalPolling = true
	s.Accounts[1] = local
	callback(403)
	s.Accounts[1] = account
	callback(200)
	callback(200)
	step()
	count(0)
	r := httptest.NewRequest("POST", u.Path, strings.NewReader("card=approve"))
	r.Header.Set("Origin", acquiring.PublicOrigin)
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w := httptest.NewRecorder()
	gateway.ServeHTTP(w, r)
	require.Equal(t, 303, w.Code)
	step()
	count(1)
	callback(200)
	count(1)
	data, _ := json.Marshal(platform.PaymentProcessed{OrderID: o.ID, PaymentID: a.ID, Status: "accepted"})
	decision := platform.Event{ID: uuid.NewString(), Type: "booking.payment_processed", Data: data}
	require.NoError(t, s.HandleEvent(ctx, decision))
	require.NoError(t, s.HandleEvent(ctx, decision))
	refund := func(amount int64) {
		data, _ = json.Marshal(platform.WebRefund{OrderID: o.ID, PaymentID: a.ID, Total: amount})
		require.NoError(t, s.HandleEvent(ctx, platform.Event{Type: "booking.web_refund", Data: data}))
	}
	refund(1000)
	step()
	refund(1000)
	refund(500)
	refund(o.Amount)
	items = report("finance", "?bath_id=1", 200)
	require.Len(t, items, 1)
	require.Equal(t, "refund_pending", items[0].Kind)
	step() // Only 1000 should be submitted despite the raised total.
	st, err := provider.Status(ctx, filepath.Base(u.Path))
	require.NoError(t, err)
	require.Equal(t, int64(1000), st.Info.Refunded)
	step()
	step()
	step()
	step()
	a, err = scan(db.QueryRow(ctx, "SELECT "+columns+" FROM attempts WHERE id=$1", a.ID))
	require.NoError(t, err)
	require.Equal(t, "accepted", a.Status)
	require.Equal(t, o.Amount, a.Refunded)
	require.Empty(t, report("finance", "", 200))
	count(1)
}

func TestBankIdentity(t *testing.T) {
	j := job{id: uuid.NewString(), bank: uuid.NewString(), amount: 2000}
	state := 2
	st := acquiring.Status{Number: strings.ReplaceAll(j.id, "-", ""), ID: j.bank, Currency: "643", Amount: 2000, State: &state}
	require.True(t, j.matches(st))
	sandbox := j
	sandbox.mode = "alfa_test"
	require.False(t, sandbox.matches(st))
	rubles := st
	rubles.Currency = "810"
	require.True(t, sandbox.matches(rubles))
	require.False(t, j.matches(rubles))
	for _, change := range []func(*acquiring.Status){
		func(s *acquiring.Status) { s.Amount++ },
		func(s *acquiring.Status) { s.Currency = "840" },
		func(s *acquiring.Status) { s.ID = uuid.NewString() },
		func(s *acquiring.Status) { s.Number = strings.Repeat("0", 32) },
		func(s *acquiring.Status) { s.State = nil },
	} {
		bad := st
		change(&bad)
		require.False(t, j.matches(bad))
	}
}

func TestAlfaFullReversal(t *testing.T) {
	j := job{id: uuid.NewString(), bank: uuid.NewString(), mode: "alfa_test", amount: 50000, target: 50000, inflight: 50000}
	state := 3
	zero, nonzero := int64(0), int64(50000)
	st := acquiring.Status{Number: strings.ReplaceAll(j.id, "-", ""), ID: j.bank, Amount: j.amount, Currency: "810", State: &state, Info: &acquiring.Amounts{State: "REVERSED", Approved: &zero, Deposited: &zero}}
	require.True(t, j.fullReversal(st))
	for _, change := range []func(*job, *acquiring.Status){
		func(j *job, _ *acquiring.Status) { j.inflight = 0 },
		func(j *job, _ *acquiring.Status) { j.target = 25000; j.inflight = 25000 },
		func(j *job, _ *acquiring.Status) { j.refunded = 20000 },
		func(j *job, _ *acquiring.Status) { j.mode = "alfa_emulator" },
		func(_ *job, s *acquiring.Status) { s.Info.Deposited = &nonzero },
		func(_ *job, s *acquiring.Status) { s.Info.Approved = nil },
		func(_ *job, s *acquiring.Status) { s.Info.State = "REFUNDED" },
		func(_ *job, s *acquiring.Status) { s.Amount++ },
		func(_ *job, s *acquiring.Status) { s.ID = uuid.NewString() },
		func(_ *job, s *acquiring.Status) { s.State = nil },
	} {
		bad, v, info := j, st, *st.Info
		v.Info = &info
		change(&bad, &v)
		require.False(t, bad.fullReversal(v))
	}
}
