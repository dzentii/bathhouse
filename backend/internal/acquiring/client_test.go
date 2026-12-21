package acquiring

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

func TestChecksum(t *testing.T) {
	key := uuid.NewString()
	v := url.Values{"status": {"1"}, "mdOrder": {"abc"}, "amount": {"123"}, "operation": {"deposited"}, "orderNumber": {"def"}}
	h := hmac.New(sha256.New, []byte(key))
	h.Write([]byte("amount;123;mdOrder;abc;operation;deposited;orderNumber;def;status;1;"))
	v.Set("checksum", hex.EncodeToString(h.Sum(nil)))
	require.True(t, Verify(v, key))
	v.Set("amount", "124")
	require.False(t, Verify(v, key))
	v.Add("amount", "123")
	require.False(t, Verify(v, key))
}
func TestModes(t *testing.T) {
	path := t.TempDir() + "/config"
	a := Account{User: "local-test", Mode: "alfa_emulator", Password: uuid.NewString(), Secret: uuid.NewString(), Organization: "Баня", Return: "http://127.0.0.1:14291/"}
	write := func() { data, _ := json.Marshal(Accounts{1: a}); require.NoError(t, os.WriteFile(path, data, 0600)) }
	write()
	_, err := Load(path, true)
	require.NoError(t, err)
	a.Mode = "alfa_test"
	a.User = "test"
	a.Return = "https://example.org/"
	write()
	t.Setenv("ALLOW_ALFA_TEST", "")
	_, err = Load(path, false)
	require.Error(t, err)
	t.Setenv("ALLOW_ALFA_TEST", "1")
	_, err = Load(path, false)
	require.NoError(t, err)
	_, err = Load(path, true)
	require.Error(t, err)
	a.Mode = "alfa_live"
	write()
	_, err = Load(path, false)
	require.Error(t, err)
}
func TestRegistrationGuards(t *testing.T) {
	for _, reply := range []string{`{"errorCode":"0","orderId":"1","formUrl":"https://other.invalid/pay"}`, `{"errorCode":"1","formUrl":"https://alfa.rbsuat.com/pay","orderId":"1"}`, strings.Repeat("x", 70000)} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(reply)) }))
		c := Client{Origin: server.URL, Public: TestOrigin}
		_, err := c.Register(context.Background(), Request{Deadline: time.Now().Add(time.Minute)})
		server.Close()
		require.Error(t, err)
	}
}

func TestLookupRequiresMatchingIdentifiers(t *testing.T) {
	for _, tc := range []struct {
		name, reply string
		ok          bool
	}{
		{"attributes", `{"errorCode":"0","orderNumber":"test","orderStatus":2,"attributes":[{"name":"mdOrder","value":"bank-id"}]}`, true},
		{"missing", `{"errorCode":"0","orderNumber":"test","orderStatus":2}`, false},
		{"wrong_order", `{"errorCode":"0","orderNumber":"another","orderId":"bank-id","orderStatus":2}`, false},
		{"conflicting", `{"errorCode":"0","orderNumber":"test","orderId":"other","orderStatus":2,"attributes":[{"name":"mdOrder","value":"bank-id"}]}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "POST" || r.URL.Path != "/payment/rest/getOrderStatusExtended.do" || r.PostFormValue("orderNumber") != "test" || r.PostFormValue("orderId") != "" {
					t.Error("wrong lookup request")
				}
				_, _ = w.Write([]byte(tc.reply))
			}))
			defer server.Close()
			st, err := (Client{Origin: server.URL}).Lookup(context.Background(), "test")
			if tc.ok {
				require.NoError(t, err)
				require.Equal(t, "bank-id", st.ID)
			} else {
				require.Error(t, err)
			}
		})
	}
}

func TestLocalPollingOnlyForDevelopmentSandbox(t *testing.T) {
	t.Setenv("APP_ENV", "development")
	t.Setenv("ALLOW_ALFA_TEST", "1")
	path := t.TempDir() + "/account.json"
	a := Account{Mode: "alfa_test", User: "sandbox-api", Password: uuid.NewString(), Return: "http://localhost:4200/result/", LocalPolling: true, Organization: "test"}
	write := func(account Account) {
		data, err := json.Marshal(Accounts{1: account, 2: account})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(path, data, 0600))
	}
	write(a)
	accounts, err := Load(path, false)
	require.NoError(t, err)
	require.Len(t, accounts, 2)
	require.Equal(t, TestOrigin, accounts[2].Client().Origin)
	require.Empty(t, accounts[1].Secret)
	_, err = Load(path, true)
	require.Error(t, err)
	for _, change := range []func(*Account){
		func(a *Account) { a.Return = "http://localhost:4200.example.org/result/" },
		func(a *Account) { a.Return = "http://localhost:4200/result/?token=x" },
		func(a *Account) { a.Mode = "alfa_live" },
		func(a *Account) { a.Secret = uuid.NewString() },
		func(a *Account) { a.LocalPolling = false; a.Return = "https://example.org/" },
	} {
		bad := a
		change(&bad)
		write(bad)
		_, err = Load(path, false)
		require.Error(t, err)
	}
	write(a)
	t.Setenv("APP_ENV", "production")
	_, err = Load(path, false)
	require.Error(t, err)
	t.Setenv("APP_ENV", "development")
	t.Setenv("ALLOW_ALFA_TEST", "")
	_, err = Load(path, false)
	require.Error(t, err)
}

func TestAlfaFormOrigins(t *testing.T) {
	bank := Account{Mode: "alfa_test"}.Client()
	for raw, want := range map[string]bool{
		TestOrigin + "/checkout":                           true,
		TestFormOrigin + "/checkout":                       true,
		"http://uatpayment2way.com/checkout":               false,
		"https://uatpayment2way.com.evil.example/checkout": false,
		"https://example.com@uatpayment2way.com/checkout":  false,
		"https://uatpayment2way.com:444/checkout":          false,
	} {
		u, err := url.Parse(raw)
		require.NoError(t, err)
		require.Equal(t, want, bank.allowedForm(u), raw)
		require.False(t, Account{Mode: "alfa_emulator"}.Client().allowedForm(u))
	}
}

func TestBankOrderNotFoundOnlyOnExplicitLookup(t *testing.T) {
	for _, tc := range []struct {
		reply string
		want  error
	}{
		{`{"errorCode":"6","errorMessage":"Заказ не найден"}`, ErrOrderNotFound},
		{`{"errorCode":"6","errorMessage":"Заказ не найден","orderStatus":2}`, ErrInvalid},
		{`{"errorCode":"6","errorMessage":"Ошибка"}`, ErrInvalid},
		{`{"errorCode":"5","errorMessage":"Заказ не найден"}`, ErrInvalid},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(tc.reply)) }))
		client := Client{Origin: server.URL}
		_, err := client.Lookup(context.Background(), "test")
		require.ErrorIs(t, err, tc.want)
		_, err = client.Status(context.Background(), "bank-id")
		require.ErrorIs(t, err, ErrInvalid)
		server.Close()
	}
}
