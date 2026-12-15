package integration

import (
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"banya.local/backend/internal/acquiring"
	"github.com/stretchr/testify/require"
)

func TestAlfaEmulator(t *testing.T) {
	if os.Getenv("BANYA_EMULATOR") != "1" {
		t.Skip("requires isolated emulator for bath 1")
	}
	s := newSuite(t)
	s.login()
	c := s.create(s.find("b1-female-general", 2))
	h := s.hold(c)
	path := "/api/v1/orders/" + c.Order.ID
	var list struct {
		Provider string `json:"provider"`
	}
	s.call("GET", path+"/payments", c.Token, "", nil, 200, &list)
	require.Equal(t, "alfa_emulator", list.Provider)
	body := paymentBody(h, "success")
	s.call("POST", path+"/payments", c.Token, "", body, 400, nil)
	delete(body, "outcome")
	var a attempt
	checkoutAttempt := func(card string, release bool) {
		s.call("POST", path+"/payments", c.Token, "", body, 202, &a)
		var checkout string
		require.Eventually(t, func() bool {
			code, b, err := s.raw("GET", path+"/payments/"+a.ID, c.Token, "", nil)
			var v struct {
				URL string `json:"payment_url"`
			}
			if err != nil || code != 200 || json.Unmarshal(b, &v) != nil || v.URL == "" {
				return false
			}
			checkout = v.URL
			return true
		}, 25*time.Second, 500*time.Millisecond)
		require.Empty(t, s.read(c).TicketURL)
		require.True(t, strings.HasPrefix(checkout, acquiring.PublicOrigin+"/checkout/"))
		if s.base == "http://gateway:8080" {
			checkout = strings.Replace(checkout, acquiring.PublicOrigin, acquiring.EmulatorOrigin, 1)
		}
		if release {
			s.release(c)
		}
		req, err := http.NewRequest("POST", checkout, strings.NewReader("card="+card))
		require.NoError(t, err)
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Origin", acquiring.PublicOrigin)
		client := http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		res, err := client.Do(req)
		require.NoError(t, err)
		res.Body.Close()
		require.Equal(t, 303, res.StatusCode)
		if release {
			s.waitAttempt(c, a, "rejected")
			require.Empty(t, s.read(c).TicketURL)
		} else if card == "decline" {
			s.waitAttempt(c, a, "declined")
			require.Empty(t, s.read(c).TicketURL)
		} else {
			s.waitAttempt(c, a, "accepted")
		}
	}
	checkoutAttempt("decline", false)
	checkoutAttempt("approve", false)
	var o staffOrderView
	s.call("GET", path, c.Token, "", nil, 200, &o)
	require.NotEmpty(t, o.TicketURL)
	ticket, err := url.Parse(o.TicketURL)
	require.NoError(t, err)
	s.call("GET", ticket.Path, "", "", nil, 200, nil)
	base := "/api/v1/admin/orders/" + o.ID + "/refund"
	waitRefund := func(total int64) {
		require.Eventually(t, func() bool {
			code, b, e := s.raw("GET", path+"/payments/"+a.ID, c.Token, "", nil)
			var v struct {
				Refunded int64 `json:"bank_refunded_kopecks"`
			}
			return code == 200 && e == nil && json.Unmarshal(b, &v) == nil && v.Refunded == total
		}, 30*time.Second, 500*time.Millisecond)
	}
	var total int64
	for _, i := range []int{1, 2} {
		in := map[string]any{"version": o.Version, "seat_indices": []int{i}}
		var preview struct {
			Amount int64 `json:"refund_kopecks"`
		}
		s.call("POST", base+"-preview", s.admin, "", in, 200, &preview)
		require.Positive(t, preview.Amount)
		in["expected_amount_kopecks"] = preview.Amount
		s.call("POST", base, s.admin, "", in, 200, &o)
		total += preview.Amount
		waitRefund(total)
	}
	require.Equal(t, h.Order.Amount, total)
	s.call("GET", ticket.Path, "", "", nil, 404, nil)

	// Money arriving after the visitor released the hold must be returned without a ticket.
	c = s.create(s.find("b1-female-general", 1))
	h = s.hold(c)
	path = "/api/v1/orders/" + c.Order.ID
	body = paymentBody(h, "success")
	delete(body, "outcome")
	checkoutAttempt("approve", true)
	waitRefund(h.Order.Amount)

	// Two different gateway orders back one sauna booking. Reconcile both refund
	// targets independently, even when the cancellation fee leaves a partial refund.
	const sauna = "b1-sauna-pool-1"
	setDeposit(s, sauna, 50)
	t.Cleanup(func() { setDeposit(s, sauna, 0) })
	c = s.create(s.find(sauna, 1))
	h = s.hold(c)
	path = "/api/v1/orders/" + c.Order.ID
	body = paymentBody(h, "success")
	delete(body, "outcome")
	deposit := h.Order.Quote.Deposit
	require.Positive(t, deposit)
	body["part"], body["amount_kopecks"] = "deposit", deposit
	checkoutAttempt("approve", false)
	first := a
	require.Empty(t, s.read(c).TicketURL)
	body["part"], body["amount_kopecks"] = "balance", h.Order.Amount-deposit
	checkoutAttempt("approve", false)
	require.NotEqual(t, first.ID, a.ID)
	require.NotEmpty(t, s.read(c).TicketURL)
	base = "/api/v1/admin/orders/" + c.Order.ID
	var ledger settlementView
	s.call("GET", base+"/settlement", s.admin, "", nil, 200, &ledger)
	require.Equal(t, "matched", ledger.Reconciliation.State)
	require.Equal(t, h.Order.Amount, ledger.Recorded)
	in := map[string]any{"version": ledger.Version}
	var preview struct {
		Amount int64 `json:"refund_kopecks"`
	}
	s.call("POST", base+"/refund-preview", s.admin, "", in, 200, &preview)
	in["expected_amount_kopecks"] = preview.Amount
	s.call("POST", base+"/refund", s.admin, "", in, 200, nil)
	require.Empty(t, s.read(c).TicketURL)
	waitRefund(h.Order.Amount - deposit)
	a = first
	waitRefund(preview.Amount - (h.Order.Amount - deposit))
	s.call("GET", base+"/settlement", s.admin, "", nil, 200, &ledger)
	require.Equal(t, "returned", ledger.State)
	require.Equal(t, "matched", ledger.Reconciliation.State)
	require.Equal(t, preview.Amount, ledger.Reconciliation.Refunded)
}
