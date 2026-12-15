package booking

import (
	"context"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestAccountingInvariants(t *testing.T) {
	for _, text := range []string{"=SUM(A1)", "\t@x", "\uFEFF+1", " -6", "＋42"} {
		require.Equal(t, "'"+text, csvText(text))
	}
	require.Equal(t, "b1-male", csvText("b1-male"))
	var totals turnover
	totals.add(moneyGroup{Kind: "deposit", Gross: 501, Method: "web", Valid: true})
	totals.add(moneyGroup{Kind: "balance", Gross: 500, Method: "web", Valid: true})
	totals.add(moneyGroup{Kind: "refund", Refund: 901, Withheld: 100, Method: "web", Valid: true})
	totals.add(moneyGroup{Kind: "overtime", Gross: 500, Method: "cash", Valid: true})
	totals.add(moneyGroup{Kind: "ticket", Gross: 30, Method: "card", Count: 1})
	require.EqualValues(t, 630, totals.Net)
	require.EqualValues(t, 500, totals.ShiftNet)
	require.EqualValues(t, 30, totals.Gap)
	require.EqualValues(t, 1, totals.Invalid)
	require.Equal(t, totals.Net, totals.Web+totals.Cash+totals.Card)
}
func TestRecoveryGuards(t *testing.T) {
	x := orderProbe{source: "web", status: "confirmed", amount: 800, refund: 400, recorded: 400, ledger: true, resources: []string{"a", "b"}, active: []string{"a", "b"}, returned: []int{2}, refundSeats: []int{2}}
	require.Equal(t, []string{"b"}, x.stale())
	require.True(t, x.allows("release_stale", "mock"))
	for _, state := range []string{"", "mismatch", "unavailable", "payment_pending"} {
		require.False(t, x.allows("release_stale", state))
	}
	require.True(t, x.allows("retry_refund_check", "refund_not_received"))
	x.inside = true
	require.False(t, x.allows("release_stale", "matched"))
	x.inside = false
	x.refundSeats = []int{1}
	require.True(t, x.badRefund())
	require.False(t, x.allows("release_stale", "matched"))
	x.refundSeats = []int{2}
	x.resources[0] = "b"
	require.False(t, x.allows("release_stale", "matched"))
	x.resources[0] = "a"
	x.recorded = 700
	require.False(t, x.allows("retry_refund_check", "refund_not_received"))
}
func TestRegressionPerformanceQueries(t *testing.T) {
	s, _ := auditService(t)
	ctx := context.Background()
	d := "b1-male-general"
	from := dayStart(time.Now())
	o, _ := auditCreate(t, s, auditSelection(t, s, d))
	result, err := s.calculatePeriod(ctx, from, from.AddDate(0, 0, 6), reportFilters{departmentID: d})
	require.NoError(t, err)
	require.NotEmpty(t, result.Performance.Sessions)
	tx, err := s.DB.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, inspectOrdersSQL, false, []int32{}, nil, d, "", o.ID, 2)
	require.NoError(t, err)
	probe, err := pgx.CollectOneRow(rows, readProbe)
	require.NoError(t, err)
	require.Equal(t, o.ID, probe.id)
	require.False(t, probe.badRefund())
	require.True(t, probe.ledger)
	require.NoError(t, tx.Rollback(ctx))
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(503) }))
	defer down.Close()
	s.Config.PaymentURL = down.URL
	page := inspection{Complete: true}
	require.NoError(t, s.inspectOrders(ctx, reportFilters{}, "", o.ID, 1, &page))
	require.False(t, page.Complete)
	require.Len(t, page.Items, 1)
	require.Equal(t, "payment_unavailable", page.Items[0].Code)
	require.Equal(t, "review", page.Items[0].Action)
}
