package integration

import (
	"context"
	"crypto/rand"

	"fmt"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
)

type visitorTest struct {
	*suite
	identity *pgxpool.Pool
	inbox    string
}

func visitorSuite(t *testing.T) *visitorTest {
	path := os.Getenv("BANYA_TEST_INBOX")
	if path == "" {
		t.Skip("requires private development inbox")
	}
	s := newSuite(t)
	db, e := pgxpool.New(context.Background(), "postgres://identity:"+s.env["IDENTITY_DB_PASSWORD"]+"@"+platform.Env("BANYA_TEST_POSTGRES_ADDR", "localhost:55432")+"/identity?sslmode=disable")
	require.NoError(t, e)
	t.Cleanup(db.Close)
	return &visitorTest{s, db, path}
}

func testPhone() string {
	n, _ := rand.Int(rand.Reader, big.NewInt(100000000))
	return fmt.Sprintf("+799%08d", n)
}

func (s *visitorTest) write(path, token, key string, in any, want int) map[string]any {
	s.t.Helper()
	var out map[string]any
	s.call("POST", "/api/v1/"+path, token, key, in, want, &out)
	return out
}

func (s *visitorTest) challenge(phone, purpose, token, id string) (string, string) {
	s.t.Helper()
	return s.challengeWithKey(phone, purpose, token, id, uuid.NewString())
}

func (s *visitorTest) challengeWithKey(phone, purpose, token, id, key string) (string, string) {
	s.t.Helper()
	in := map[string]string{"phone": phone, "purpose": purpose, "order_id": id}
	out := s.write("visitor/codes", token, key, in, 200)
	require.Len(s.t, out, 1)
	cid := out["challenge_id"].(string)
	require.NoError(s.t, uuid.Validate(cid))
	var code []byte
	require.Eventually(s.t, func() bool {
		var e error
		if s.inbox == "compose" {
			ctx, cancel := context.WithTimeout(s.t.Context(), 3*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, "docker", "compose", "exec", "-T", "identity", "cat", "/tmp/inbox/"+cid+".otp")
			cmd.Dir = "../.."
			code, e = cmd.Output()
		} else {
			code, e = os.ReadFile(filepath.Join(s.inbox, cid+".otp"))
		}
		return e == nil && len(code) == 6
	}, 10*time.Second, 400*time.Millisecond)
	return cid, string(code)
}

func (s *visitorTest) proof(phone, purpose, token, id string) string {
	s.t.Helper()
	cid, code := s.challenge(phone, purpose, token, id)
	body := map[string]string{"challenge_id": cid, "code": code}
	return s.write("visitor/verify", "", "", body, 200)["proof"].(string)
}

func (s *visitorTest) age(phone string) {
	_, e := s.identity.Exec(context.Background(), "UPDATE visitor_codes SET created_at=created_at-interval '61 seconds' WHERE phone=$1", phone)
	require.NoError(s.t, e)
}

func (s *visitorTest) register(phone, password string) map[string]any {
	s.t.Helper()
	in := map[string]string{"proof": s.proof(phone, "register", "", ""), "password": password}
	return s.write("visitor/register", "", "", in, 200)
}

// Exercise retries once, not for every fixture sharing the CI runner's IP.
func TestVisitorRegistrationReplay(t *testing.T) {
	s := visitorSuite(t)
	phone := testPhone()
	key := uuid.NewString()
	id, code := s.challengeWithKey(phone, "register", "", "", key)
	request := map[string]string{"phone": phone, "purpose": "register", "order_id": ""}
	require.Equal(t, id, s.write("visitor/codes", "", key, request, 200)["challenge_id"])
	body := map[string]string{"challenge_id": id, "code": code}
	key = uuid.NewString()
	proof := s.write("visitor/verify", "", key, body, 200)["proof"]
	require.True(t, proof == s.write("visitor/verify", "", key, body, 200)["proof"])
	s.write("visitor/verify", "", "", body, 401)

	key = uuid.NewString()
	in := map[string]any{"proof": proof, "password": uuid.NewString()}
	out := s.write("visitor/register", "", key, in, 200)
	require.True(t, out["token"] == s.write("visitor/register", "", key, in, 200)["token"])
	s.write("visitor/register", "", "", in, 401)
}

func TestVisitorCabinet(t *testing.T) {
	s := visitorSuite(t)
	s.login()
	a := s.register(testPhone(), uuid.NewString())["token"].(string)
	b := s.register(testPhone(), uuid.NewString())["token"].(string)
	s.call("GET", "/api/v1/admin/me", a, "", nil, 401, nil)
	s.call("GET", "/api/v1/visitor/me", s.admin, "", nil, 401, nil)
	s.call("GET", "/api/v1/cabinet/orders", s.admin, "", nil, 401, nil)
	d := reviewDepartment(s.suite, "session")
	sel := s.find(d.ID, 1)
	phone := testPhone()
	input := map[string]any{"selection": sel, "buyer": map[string]string{"name": "QA", "phone": phone}}
	var c created
	s.call("POST", "/api/v1/cabinet/orders", a, "", input, 201, &c)
	require.Empty(t, c.Token)
	c.Token = a
	path := "/api/v1/orders/" + c.Order.ID
	s.call("GET", path, b, "", nil, 404, nil)
	s.call("GET", path, a, "", nil, 200, nil)
	s.call("POST", "/api/v1/cabinet/orders/"+c.Order.ID+"/repeat-quote", a, "", map[string]any{"starts_at": sel.StartsAt, "ends_at": sel.EndsAt}, 200, nil)
	var guest created
	s.call("POST", "/api/v1/orders", "", "", input, 201, &guest)
	target := "cabinet/orders/" + guest.Order.Number + "/attach"
	guestPath := "/api/v1/orders/" + guest.Order.ID
	replacement := testPhone()
	s.call("PATCH", guestPath, guest.Token, "", map[string]any{"version": 1, "buyer": map[string]string{"name": "QA", "phone": replacement}}, 200, nil)
	s.write(target, a, "", map[string]string{"order_token": guest.Token, "proof": s.proof(replacement, "claim", a, guest.Order.Number)}, 404)
	claim := map[string]string{"order_token": guest.Token}
	s.write(target, a, "", claim, 404)
	proof := s.proof(phone, "claim", a, guest.Order.Number)
	s.write(target, b, "", map[string]string{"order_token": guest.Token, "proof": proof}, 401)
	s.write(target, a, "", map[string]string{"order_token": uuid.NewString(), "proof": proof}, 404)
	claim["proof"] = proof
	done := make(chan int, 2)
	for range 2 {
		go func() { code, _, _ := s.raw("POST", "/api/v1/"+target, a, "", claim); done <- code }()
	}
	require.ElementsMatch(t, []int{200, 404}, []int{<-done, <-done})
	s.call("GET", "/api/v1/orders/"+guest.Order.ID, a, "", nil, 200, nil)
	s.release(guest)
	h := s.hold(c)
	var attempt attempt
	s.call("POST", path+"/payments", a, "", paymentBody(h, "success"), 202, &attempt)
	s.waitAttempt(c, attempt, "accepted")
	for _, list := range []string{"orders", "tickets", "payments", "visits", "refunds"} {
		var out struct {
			Items []map[string]any
			More  bool `json:"has_more"`
		}
		url := "/api/v1/cabinet/" + list + "?limit=1&department_id=" + d.ID
		s.call("GET", url, a, "", nil, 200, &out)
		if list == "orders" {
			require.True(t, out.More)
		}
		if list == "tickets" || list == "payments" {
			require.Len(t, out.Items, 1)
			require.Equal(t, c.Order.ID, out.Items[0]["order_id"])
		}
		s.call("GET", url, b, "", nil, 200, &out)
		require.Empty(t, out.Items)
	}
	s.write("visitor/revoke", a, "", map[string]string{}, 200)
	s.call("GET", path, a, "", nil, 401, nil)
	s.call("GET", path+"/payments", a, "", nil, 404, nil)
	s.call("GET", "/api/v1/cabinet/orders", a, "", nil, 401, nil)
}

func TestVisitorRecovery(t *testing.T) {
	s := visitorSuite(t)
	s.login()
	phone, password := testPhone(), uuid.NewString()
	user := s.register(phone, password)
	token := user["token"].(string)
	s.write("visitor/profile", token, "", map[string]string{"name": "Иван"}, 200)
	var me struct {
		Number   string `json:"profile_number"`
		Name     string
		Sessions []struct{ ID string }
	}
	s.call("GET", "/api/v1/visitor/me", token, "", nil, 200, &me)
	require.Equal(t, "Иван", me.Name)
	require.Regexp(t, "^[1-9][0-9]{5,17}$", me.Number)
	s.write("admin/visitor-recovery", s.admin, "", map[string]any{"visitor_id": user["id"], "phone": phone, "reason": "Проверка старого номера"}, 400)
	s.age(phone)
	require.NotContains(t, user, "recovery_key")
	login := s.write("visitor/login", "", "", map[string]string{"password": password, "phone": "8" + phone[2:]}, 200)
	s.write("visitor/revoke", login["token"].(string), "", map[string]string{"session_id": me.Sessions[0].ID}, 200)
	s.call("GET", "/api/v1/visitor/me", token, "", nil, 401, nil)
	s.age(phone)
	password = uuid.NewString()
	s.write("visitor/reset", "", "", map[string]string{"password": password}, 401)
	proof := s.proof(phone, "reset", "", "")
	body := map[string]string{"proof": proof, "password": password}
	key := uuid.NewString()
	reset := s.write("visitor/reset", "", key, body, 200)
	require.Equal(t, reset, s.write("visitor/reset", "", key, body, 200))
	s.write("visitor/reset", "", "", body, 401)
	s.write("admin/visitor-recovery", s.admin, "", map[string]string{"phone": phone, "purpose": "reset", "reason": "Проверка отменённого пути сброса пароля"}, 400)
	require.NotContains(t, reset, "recovery_key")
	s.call("GET", "/api/v1/visitor/me", login["token"].(string), "", nil, 401, nil)
	token = reset["token"].(string)
	s.age(phone)
	next := testPhone()
	change := map[string]string{"proof": s.proof(next, "new", token, ""), "password": password}
	s.write("visitor/phone", token, "", change, 401)
	change["old_proof"] = s.proof(phone, "old", token, "")
	changed := s.write("visitor/phone", token, "", change, 200)
	s.call("GET", "/api/v1/visitor/me", token, "", nil, 401, nil)
	final := testPhone()
	restore := map[string]any{"visitor_id": me.Number, "password": password, "proof": s.proof(final, "restore", "", "")}
	s.write("visitor/restore", "", "", restore, 401)
	s.write("admin/visitor-recovery", s.admin, "", map[string]any{"visitor_id": me.Number, "phone": final, "reason": "Проверка личности по заявлению"}, 200)
	restored := s.write("visitor/restore", "", "", restore, 200)
	s.call("GET", "/api/v1/visitor/me", changed["token"].(string), "", nil, 401, nil)
	token = restored["token"].(string)
	d := reviewDepartment(s.suite, "session")
	var purchase created
	s.call("POST", "/api/v1/cabinet/orders", token, "", map[string]any{"selection": s.find(d.ID, 1), "buyer": map[string]string{"name": "QA", "phone": final}}, 201, &purchase)
	s.age(final)
	s.write("visitor/close", token, "", map[string]string{"password": password, "proof": s.proof(final, "close", token, "")}, 200)
	s.call("GET", "/api/v1/visitor/me", token, "", nil, 401, nil)
	s.age(final)
	newOwner := s.register(final, uuid.NewString())["token"].(string)
	s.call("GET", "/api/v1/orders/"+purchase.Order.ID, newOwner, "", nil, 404, nil)
	s.call("GET", "/api/v1/admin/orders/"+purchase.Order.ID, s.admin, "", nil, 200, nil)
}

func TestVisitorLimits(t *testing.T) {
	s := visitorSuite(t)
	phone := testPhone()
	id, code := s.challenge(phone, "login", "", "")
	in := map[string]string{"phone": phone, "purpose": "login"}
	s.write("visitor/codes", "", "", in, 429)
	wrong := []byte(code)
	wrong[0] = '0' + (wrong[0]-'0'+1)%10
	for range 5 {
		s.write("visitor/verify", "", "", map[string]string{"challenge_id": id, "code": string(wrong)}, 401)
	}
	s.write("visitor/verify", "", "", map[string]string{"challenge_id": id, "code": code}, 401)
	s.age(phone)
	s.write("visitor/codes", "", "", in, 429)
}

func TestVisitorCodeRace(t *testing.T) {
	s := visitorSuite(t)
	phone := testPhone()
	in := map[string]string{"phone": phone, "purpose": "register"}
	id, code := s.challenge(phone, "register", "", "")
	s.age(phone)
	s.write("visitor/codes", "", "", in, 200)
	s.write("visitor/verify", "", "", map[string]string{"challenge_id": id, "code": code}, 401)
	for range 3 {
		s.age(phone)
		s.write("visitor/codes", "", "", in, 200)
	}
	s.age(phone)
	s.write("visitor/codes", "", "", in, 429)
	phone = testPhone()
	id, code = s.challenge(phone, "login", "", "")
	_, e := s.identity.Exec(context.Background(), "UPDATE visitor_codes SET created_at=now()-interval '181 seconds' WHERE id=$1", id)
	require.NoError(t, e)
	s.write("visitor/verify", "", "", map[string]string{"challenge_id": id, "code": code}, 401)
	id, code = s.challenge(phone, "login", "", "")
	done := make(chan int, 2)
	for range 2 {
		go func() {
			status, _, _ := s.raw("POST", "/api/v1/visitor/verify", "", "", map[string]string{"challenge_id": id, "code": code})
			done <- status
		}()
	}
	require.ElementsMatch(t, []int{200, 401}, []int{<-done, <-done})
}

func TestVisitorCash(t *testing.T) {
	s := visitorSuite(t)
	s.login()
	d := reviewDepartment(s.suite, "session")
	sel := s.find(d.ID, 1)
	var price quote
	s.call("POST", "/api/v1/quotes", "", "", sel, 200, &price)
	var shift shiftView
	s.call("POST", shifts, s.admin, "", map[string]any{"bath_id": d.BathID, "opening_kopecks": 0}, 201, &shift)
	t.Cleanup(func() {
		s.call("GET", shifts+"/"+shift.ID, s.admin, "", nil, 200, &shift)
		s.call("POST", shifts+"/"+shift.ID+"/close", s.admin, "", map[string]any{"version": shift.Version, "actual_kopecks": shift.Expected}, 200, nil)
	})
	phone := testPhone()
	body := map[string]any{"selection": sel, "buyer": map[string]string{"name": "QA", "phone": phone}, "expected_amount_kopecks": price.Amount, "hold_minutes": 3}
	var o staffOrderView
	const base = "/api/v1/admin/cashier/holds"
	s.call("POST", base, s.admin, "", body, 201, &o)
	s.call("POST", base+"/"+o.ID+"/confirm", s.admin, "", map[string]any{"version": o.Version, "test_tender": "cash", "expected_amount_kopecks": price.Amount, "shift_id": shift.ID}, 200, nil)
	a := s.register(testPhone(), uuid.NewString())["token"].(string)
	issue := func() string {
		return s.write("admin/orders/"+o.Number+"/visitor-code", s.admin, "", map[string]bool{"purchase_verified": true}, 200)["claim_code"].(string)
	}
	s.write("cabinet/orders/"+o.ID+"/mail", a, "", map[string]any{}, 404)
	old := issue()
	fresh := issue()
	target := "cabinet/orders/" + o.Number + "/attach"
	claim := map[string]string{"claim_code": fresh}
	s.write(target, a, "", claim, 404)
	claim["proof"] = s.proof(phone, "claim", a, o.Number)
	claim["claim_code"] = old
	s.write(target, a, "", claim, 404)
	claim["claim_code"] = fresh
	key := uuid.NewString()
	s.write(target, a, key, claim, 200)
	s.write(target, a, key, claim, 200)
	s.write(target, a, "", claim, 404)
	s.call("GET", "/api/v1/orders/"+o.ID, a, "", nil, 404, nil)
	var tickets struct {
		Items []struct {
			URL string `json:"ticket_url"`
		}
	}
	s.call("GET", "/api/v1/cabinet/tickets", a, "", nil, 200, &tickets)
	require.Len(t, tickets.Items, 1)
	require.NotEmpty(t, tickets.Items[0].URL)
	// A counter sale without buyer data can be claimed by exactly one account.
	var info managedDepartment
	s.call("POST", fmt.Sprintf("/api/v1/admin/baths/%d/departments", d.BathID), s.admin, "", map[string]any{"name": "Вход", "mode": "info", "active": true}, 202, &info)
	s.waitDepartment(info.ID)
	path := "/api/v1/admin/walkins/" + info.ID
	s.call("PUT", path, s.admin, "", map[string]any{"version": 0, "unit_kopecks": 10000, "duration_minutes": 60, "enabled": true, "capacity": 2}, 200, nil)
	s.call("POST", path+"/sales", s.admin, "", map[string]any{"shift_id": shift.ID, "version": 1, "test_tender": "card", "guests": []map[string]int{{"age": 30, "count": 1}}, "expected_amount_kopecks": 10000}, 201, &o)
	target = "cabinet/orders/" + o.Number + "/attach"
	expired := issue()
	_, err := s.db.Exec(context.Background(), "UPDATE visitor_claims SET expires_at=now() WHERE order_id=$1", o.ID)
	require.NoError(t, err)
	s.write(target, a, "", map[string]string{"claim_code": expired}, 404)
	fresh = issue()
	b := s.register(testPhone(), uuid.NewString())["token"].(string)
	done := make(chan int, 2)
	for _, tok := range []string{a, b} {
		go func() {
			code, _, _ := s.raw("POST", "/api/v1/"+target, tok, "", map[string]string{"claim_code": fresh})
			done <- code
		}()
	}
	require.ElementsMatch(t, []int{200, 404}, []int{<-done, <-done})
}
