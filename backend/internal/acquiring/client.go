package acquiring

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

const TestOrigin = "https://alfa.rbsuat.com"
const TestFormOrigin = "https://uatpayment2way.com"
const EmulatorOrigin = "http://alfa-emulator:8080"
const PublicOrigin = "http://127.0.0.1:18191"

var ErrOrderNotFound = errors.New("bank order not found by order number")
var ErrInvalid = errors.New("invalid gateway reply")

type Request struct {
	Number, Outcome string
	Amount          int64
	Deadline        time.Time
}
type Registration struct {
	OrderID string `json:"orderId"`
	FormURL string `json:"formUrl"`
	Outcome string `json:"-"`
}
type Status struct {
	Attributes []struct {
		Name  string `json:"name"`
		Value string `json:"value"`
	} `json:"attributes"`
	Number    string   `json:"orderNumber"`
	ID        string   `json:"orderId,omitempty"`
	Amount    int64    `json:"amount"`
	Currency  string   `json:"currency"`
	State     *int     `json:"orderStatus"`
	Deposited int64    `json:"depositedDate,omitempty"`
	Info      *Amounts `json:"paymentAmountInfo,omitempty"`
}
type Amounts struct {
	State     string `json:"paymentState,omitempty"`
	Approved  *int64 `json:"approvedAmount,omitempty"`
	Deposited *int64 `json:"depositedAmount,omitempty"`
	Refunded  int64  `json:"refundedAmount"`
}
type Provider interface {
	Register(context.Context, Request) (Registration, error)
	Status(context.Context, string) (Status, error)
	Refund(context.Context, string, int64, string) error
	Reverse(context.Context, string) error
}
type Mock struct{}

func (Mock) Register(_ context.Context, r Request) (Registration, error) {
	if r.Outcome != "success" && r.Outcome != "declined" {
		return Registration{}, ErrInvalid
	}
	return Registration{Outcome: r.Outcome}, nil
}

var ErrLocal = errors.New("mock settled locally")

func (Mock) Status(context.Context, string) (Status, error)      { return Status{}, ErrLocal }
func (Mock) Refund(context.Context, string, int64, string) error { return ErrLocal }
func (Mock) Reverse(context.Context, string) error               { return ErrLocal }

type Client struct{ Origin, Public, Return, User, Password, Secret string }

var httpClient = &http.Client{Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (c Client) call(ctx context.Context, method string, v url.Values, out any) error {
	v.Set("userName", c.User)
	v.Set("password", c.Password)
	req, err := http.NewRequestWithContext(ctx, "POST", c.Origin+"/payment/rest/"+method+".do", strings.NewReader(v.Encode()))
	if err != nil {
		return ErrInvalid
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := httpClient.Do(req)
	if err != nil {
		return ErrInvalid
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return ErrInvalid
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, 65537))
	var code struct {
		Code    json.Number `json:"errorCode"`
		Message string      `json:"errorMessage"`
		ID      string      `json:"orderId"`
		State   *int        `json:"orderStatus"`
	}
	if err != nil || len(b) > 65536 || json.Unmarshal(b, &code) != nil {
		return ErrInvalid
	}
	if method == "getOrderStatusExtended" && v.Get("orderNumber") != "" && code.Code == "6" &&
		code.Message == "Заказ не найден" && code.ID == "" && code.State == nil {
		return ErrOrderNotFound
	}
	if code.Code != "0" && !(method == "register" && code.Code == "") {
		return ErrInvalid
	}
	if out != nil && json.Unmarshal(b, out) != nil {
		return ErrInvalid
	}
	return nil
}

// Alfa UAT uses the bank's ruble code. The local emulator uses ISO 4217.
func RubleCode(mode string) string {
	if mode == "alfa_test" {
		return "810"
	}
	return "643"
}

func (c Client) allowedForm(u *url.URL) bool {
	if u.User != nil || !strings.HasPrefix(u.Path, "/") {
		return false
	}
	origin := u.Scheme + "://" + u.Host
	return origin == c.Public || (c.Origin == TestOrigin && origin == TestFormOrigin)
}

func (c Client) Register(ctx context.Context, r Request) (Registration, error) {
	var a Registration
	ttl := int64(time.Until(r.Deadline) / time.Second)
	if ttl < 1 {
		return a, ErrInvalid
	}
	currency := "643"
	if c.Origin == TestOrigin {
		currency = RubleCode("alfa_test")
	}
	err := c.call(ctx, "register", url.Values{"orderNumber": {r.Number}, "amount": {strconv.FormatInt(r.Amount, 10)}, "currency": {currency}, "returnUrl": {c.Return}, "sessionTimeoutSecs": {strconv.FormatInt(ttl, 10)}}, &a)
	u, e := url.Parse(a.FormURL)
	if err != nil || a.OrderID == "" || len(a.OrderID) > 36 || e != nil || !c.allowedForm(u) {
		return Registration{}, ErrInvalid
	}
	return a, nil
}
func (c Client) Status(ctx context.Context, id string) (Status, error) {
	return c.status(ctx, id, "")
}

// Lookup recovers a bank identifier, never a guessed checkout URL.
func (c Client) Lookup(ctx context.Context, number string) (Status, error) {
	return c.status(ctx, "", number)
}
func (c Client) status(ctx context.Context, id, number string) (Status, error) {
	v := url.Values{}
	if id != "" {
		v.Set("orderId", id)
	} else if number != "" {
		v.Set("orderNumber", number)
	} else {
		return Status{}, ErrInvalid
	}
	var a Status
	if err := c.call(ctx, "getOrderStatusExtended", v, &a); err != nil {
		return Status{}, err
	}
	if a.State == nil {
		return Status{}, ErrInvalid
	}
	for _, attr := range a.Attributes {
		if attr.Name != "mdOrder" {
			continue
		}
		if a.ID != "" && attr.Value != a.ID {
			return Status{}, ErrInvalid
		}
		a.ID = attr.Value
	}
	if len(a.ID) > 36 || id != "" && a.ID != "" && a.ID != id || number != "" && (a.Number != number || a.ID == "") {
		return Status{}, ErrInvalid
	}
	return a, nil
}
func (c Client) Refund(ctx context.Context, id string, amount int64, key string) error {
	return c.call(ctx, "refund", url.Values{"orderId": {id}, "amount": {strconv.FormatInt(amount, 10)}, "externalRefundId": {key}}, nil)
}
func (c Client) Reverse(ctx context.Context, id string) error {
	return c.call(ctx, "reverse", url.Values{"orderId": {id}}, nil)
}
func Signature(v url.Values, secret string) string {
	keys := make([]string, 0, len(v))
	for k, vs := range v {
		if len(vs) != 1 || strings.ContainsAny(k+vs[0], ";\r\n") {
			return ""
		}
		if k != "checksum" {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	h := hmac.New(sha256.New, []byte(secret))
	for _, k := range keys {
		io.WriteString(h, k+";"+v.Get(k)+";")
	}
	return strings.ToUpper(hex.EncodeToString(h.Sum(nil)))
}
func Verify(v url.Values, secret string) bool {
	sig := Signature(v, secret)
	return len(secret) >= 32 && sig != "" && hmac.Equal([]byte(sig), []byte(strings.ToUpper(v.Get("checksum"))))
}
