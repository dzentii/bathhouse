package emulator

import (
	"context"
	"crypto/hmac"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"banya.local/backend/internal/acquiring"
	"github.com/google/uuid"
)

//go:embed checkout.html
var page string
var checkout = template.Must(template.New("payment").Parse(page))

type order struct {
	ID, Number, User            string
	Amount, Refunded, Deposited int64
	State                       int
	Deadline                    time.Time
	Refunds                     map[string]int64
	Notifications               []notification
}
type notification struct {
	Operation string
	Tries     int
	Next      time.Time
}
type Server struct {
	mu                    sync.Mutex
	orders                map[string]*order
	accounts              map[string]acquiring.Account
	path, callback, fault string
	lost                  map[string]bool
	failed                bool
}

func New(accounts acquiring.Accounts, path, callback, fault string) (*Server, error) {
	s := &Server{orders: map[string]*order{}, accounts: map[string]acquiring.Account{}, path: path, callback: callback, fault: fault, lost: map[string]bool{}}
	for _, a := range accounts {
		if prev, ok := s.accounts[a.User]; a.Mode != "alfa_emulator" || ok && prev != a {
			return nil, errors.New("invalid emulator account")
		}
		s.accounts[a.User] = a
	}
	if path != "" {
		data, err := os.ReadFile(path)
		if err == nil {
			if json.Unmarshal(data, &s.orders) != nil || s.orders == nil {
				return nil, errors.New("invalid emulator state")
			}
		} else if !os.IsNotExist(err) {
			return nil, err
		}
		if !s.save() {
			return nil, errors.New("cannot persist emulator state")
		}
	}
	return s, nil
}

// Fail closed after a write error. Restart from the last complete snapshot.
func (s *Server) save() bool {
	if s.failed {
		return false
	}
	if s.path == "" {
		return true
	}
	b, err := json.Marshal(s.orders)
	if err != nil || os.WriteFile(s.path+".new", b, 0600) != nil || os.Rename(s.path+".new", s.path) != nil {
		s.failed = true
		return false
	}
	return true
}
func (s *Server) notify(o *order, op string) {
	if s.fault == "no_callback" {
		return
	}
	n := notification{Operation: op, Next: time.Now()}
	o.Notifications = append(o.Notifications, n)
	if s.fault == "duplicate" {
		o.Notifications = append(o.Notifications, n)
	}
	if s.fault == "reorder" && op == "deposited" {
		o.Notifications = append(o.Notifications, notification{Operation: "declinedByTimeout", Next: time.Now().Add(time.Second)})
	}
}
func (s *Server) expire(o *order) {
	if o.State == 0 && !time.Now().Before(o.Deadline) {
		o.State = 6
		s.notify(o, "declinedByTimeout")
	}
}
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self' http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'")
	if r.URL.Path == "/readyz" {
		w.WriteHeader(200)
		return
	}
	if r.URL.RawQuery != "" {
		w.WriteHeader(400)
		return
	}
	if r.Method == "POST" {
		r.Body = http.MaxBytesReader(w, r.Body, 2048)
		if r.Header.Get("Content-Type") != "application/x-www-form-urlencoded" || r.ParseForm() != nil {
			w.WriteHeader(400)
			return
		}
	}
	if strings.HasPrefix(r.URL.Path, "/checkout/") {
		s.show(w, r)
		return
	}
	if r.Method != "POST" || !strings.HasPrefix(r.URL.Path, "/payment/rest/") {
		w.WriteHeader(404)
		return
	}
	if s.fault == "offline" {
		w.WriteHeader(503)
		return
	}
	if s.fault == "delay" {
		time.Sleep(2 * time.Second)
	}
	v := r.PostForm
	a, ok := s.accounts[v.Get("userName")]
	if !ok || !hmac.Equal([]byte(a.Password), []byte(v.Get("password"))) {
		w.WriteHeader(403)
		return
	}
	method := strings.TrimPrefix(r.URL.Path, "/payment/rest/")
	s.mu.Lock()
	defer s.mu.Unlock()
	out, changed := s.execute(method, a, v)
	if out == nil {
		w.WriteHeader(400)
		return
	}
	if changed && !s.save() || s.failed {
		w.WriteHeader(503)
		return
	}
	key := method + v.Get("orderNumber") + v.Get("orderId") + v.Get("externalRefundId")
	if s.fault == "lost" && changed && !s.lost[key] {
		s.lost[key] = true
		w.WriteHeader(504)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(out)
}
func (s *Server) execute(method string, a acquiring.Account, v url.Values) (map[string]any, bool) {
	out := map[string]any{"errorCode": "0"}
	for _, values := range v {
		if len(values) != 1 {
			return nil, false
		}
	}
	amount, parseErr := strconv.ParseInt(v.Get("amount"), 10, 64)
	if (method == "register.do" || method == "refund.do") && parseErr != nil {
		return nil, false
	}
	if (method == "getOrderStatusExtended.do" || method == "reverse.do") && len(v) != 3 || method == "refund.do" && len(v) != 5 {
		return nil, false
	}
	if method == "register.do" {
		n := v.Get("orderNumber")
		ttl, err := strconv.Atoi(v.Get("sessionTimeoutSecs"))
		if len(v) != 7 || uuid.Validate(n) != nil || len(n) != 32 || err != nil || ttl < 1 || ttl > 86400 || amount < 1 || v.Get("currency") != "643" || v.Get("returnUrl") != a.Return {
			return nil, false
		}
		var o *order
		for _, existing := range s.orders {
			if existing.User == a.User && existing.Number == n {
				o = existing
				break
			}
		}
		fresh := o == nil
		if fresh {
			o = &order{ID: uuid.NewString(), User: a.User, Number: n, Amount: amount, Deadline: time.Now().Add(time.Duration(ttl) * time.Second), Refunds: map[string]int64{}}
			s.orders[o.ID] = o
		}
		if o.Amount != amount {
			return nil, false
		}
		out["orderId"] = o.ID
		out["formUrl"] = acquiring.PublicOrigin + "/checkout/" + o.ID
		return out, fresh
	}
	o := s.orders[v.Get("orderId")]
	if method == "getOrderStatusExtended.do" && v.Get("orderNumber") != "" {
		for _, candidate := range s.orders {
			if candidate.User == a.User && candidate.Number == v.Get("orderNumber") {
				o = candidate
				break
			}
		}
	}
	if o == nil || o.User != a.User {
		return nil, false
	}
	switch method {
	case "getOrderStatusExtended.do":
		old := o.State
		s.expire(o)
		out["orderNumber"] = o.Number
		out["orderId"] = o.ID
		out["amount"] = o.Amount
		out["currency"] = "643"
		out["orderStatus"] = o.State
		out["depositedDate"] = o.Deposited
		out["paymentAmountInfo"] = acquiring.Amounts{Refunded: o.Refunded}
		return out, old != o.State
	case "refund.do":
		key := v.Get("externalRefundId")
		if key == "" || len(key) > 30 || amount < 1 {
			return nil, false
		}
		if old, ok := o.Refunds[key]; ok {
			if old != amount {
				return nil, false
			}
			return out, false
		}
		if o.State != 2 || amount > o.Amount-o.Refunded {
			return nil, false
		}
		o.Refunds[key] = amount
		o.Refunded += amount
		if o.Refunded == o.Amount {
			o.State = 4
		}
		s.notify(o, "refunded")
		return out, true
	case "reverse.do":
		if o.State != 2 || o.Refunded != 0 {
			return nil, false
		}
		o.State = 3
		s.notify(o, "reversed")
		return out, true
	}
	return nil, false
}
func (s *Server) show(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	o := s.orders[strings.TrimPrefix(r.URL.Path, "/checkout/")]
	if o == nil {
		w.WriteHeader(404)
		return
	}
	a, ok := s.accounts[o.User]
	if !ok || s.failed {
		w.WriteHeader(503)
		return
	}
	old := o.State
	s.expire(o)
	if old != o.State && !s.save() {
		w.WriteHeader(503)
		return
	}
	if r.Method == "POST" {
		if r.Header.Get("Origin") != acquiring.PublicOrigin || len(r.PostForm) != 1 || len(r.PostForm["card"]) != 1 {
			w.WriteHeader(403)
			return
		}
		if o.State == 0 {
			switch r.PostForm.Get("card") {
			case "approve":
				o.State = 2
				o.Deposited = time.Now().UnixMilli()
				s.notify(o, "deposited")
			case "decline":
				o.State = 6
				s.notify(o, "declined")
			case "cancel":
				o.State = 3
				s.notify(o, "reversed")
			default:
				w.WriteHeader(400)
				return
			}
			if !s.save() {
				w.WriteHeader(503)
				return
			}
		}
		http.Redirect(w, r, a.Return, http.StatusSeeOther)
		return
	}
	if r.Method != "GET" {
		w.WriteHeader(405)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_ = checkout.Execute(w, map[string]any{"Org": a.Organization, "Number": o.Number, "Amount": fmt.Sprintf("%d,%02d", o.Amount/100, o.Amount%100), "Seconds": max(0, int(time.Until(o.Deadline).Seconds())), "State": o.State, "Return": a.Return})
}
func (s *Server) Run(ctx context.Context) {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.deliver(ctx)
		}
	}
}
func (s *Server) deliver(ctx context.Context) {
	s.mu.Lock()
	var target *order
	for _, o := range s.orders {
		before := o.State
		s.expire(o)
		if before != o.State {
			s.save()
		}
		if len(o.Notifications) > 0 && !time.Now().Before(o.Notifications[0].Next) {
			target = o
			break
		}
	}
	if target == nil || s.failed {
		s.mu.Unlock()
		return
	}
	o := target
	n := o.Notifications[0]
	v := url.Values{"orderNumber": {o.Number}, "mdOrder": {o.ID}, "operation": {n.Operation}, "amount": {strconv.FormatInt(o.Amount, 10)}, "status": {"1"}}
	v.Set("checksum", acquiring.Signature(v, s.accounts[o.User].Secret))
	s.mu.Unlock()
	req, err := http.NewRequestWithContext(ctx, "GET", s.callback+"?"+v.Encode(), nil)
	if err != nil {
		return
	}
	client := http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err == nil {
		res.Body.Close()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err == nil && res.StatusCode == 200 || n.Tries >= 7 {
		o.Notifications = o.Notifications[1:]
	} else {
		n.Tries++
		n.Next = time.Now().Add(time.Second << n.Tries)
		o.Notifications[0] = n
	}
	s.save()
}
