package payment

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"banya.local/backend/internal/acquiring"
	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func (s *Service) callback(w http.ResponseWriter, r *http.Request) {
	if len(r.URL.RawQuery) > 4096 {
		w.WriteHeader(400)
		return
	}
	v, err := url.ParseQuery(r.URL.RawQuery)
	number := v.Get("orderNumber")
	id, e := uuid.Parse(number)
	if err != nil || e != nil || len(number) != 32 || v.Get("mdOrder") == "" || v.Get("operation") == "" || v.Get("status") == "" {
		w.WriteHeader(400)
		return
	}
	var bath int
	var mode, merchant string
	err = s.DB.QueryRow(r.Context(), "SELECT bath_id,provider,merchant FROM attempts WHERE id=$1 AND bank_id=$2", id.String(), v.Get("mdOrder")).Scan(&bath, &mode, &merchant)
	a, ok := s.Accounts[bath]
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		w.WriteHeader(503)
		return
	}
	if !ok || err != nil || a.LocalPolling || a.Mode != mode || a.User != merchant || !acquiring.Verify(v, a.Secret) {
		w.WriteHeader(403)
		return
	}
	_, err = s.DB.Exec(r.Context(), `UPDATE attempts SET next_check=now() WHERE id=$1 AND next_check IS NOT NULL AND next_check>now()`, id.String())
	if err != nil {
		w.WriteHeader(503)
		return
	}
	w.WriteHeader(200)
}
func (s *Service) refundEvent(ctx context.Context, e platform.Event) error {
	var d platform.WebRefund
	if json.Unmarshal(e.Data, &d) != nil || uuid.Validate(d.OrderID) != nil || uuid.Validate(d.PaymentID) != nil || (e.AggregateID != "" && e.AggregateID != d.OrderID) || d.Total <= 0 {
		return errors.New("invalid web refund")
	}
	// A cumulative target tolerates duplicate and reordered events, even before booking.payment_processed.
	tag, err := s.DB.Exec(ctx, `UPDATE attempts SET refund_target=$3,next_check=now()
 WHERE order_id=$1 AND id=$2 AND provider<>'mock' AND outcome='success'
 AND refund_target<$3 AND amount_kopecks>=$3`, d.OrderID, d.PaymentID, d.Total)
	if err != nil || tag.RowsAffected() == 1 {
		return err
	}
	// A delayed lower target must not restart a settled refund. Mock refunds
	// are settled locally by Booking. Missing or unsettled legs need replay.
	var covered bool
	err = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT FROM attempts WHERE order_id=$1 AND id=$2 AND outcome='success'
 AND amount_kopecks>=$3 AND (provider='mock' OR refund_target>=$3))`, d.OrderID, d.PaymentID, d.Total).Scan(&covered)
	if err != nil {
		return err
	}
	if !covered {
		return errors.New("refund missing successful payment or exceeds amount")
	}
	return nil
}
func (s *Service) worker(ctx context.Context) {
	for ctx.Err() == nil {
		err := s.reconcile(ctx)
		if err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
		}
	}
}

type job struct {
	moveHash                    string
	part                        string
	started                     bool
	inflight                    int64
	id, order, mode, user, bank string
	bath                        int
	amount, target, refunded    int64
	deadline                    time.Time
}

func (s *Service) reconcile(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var j job
	err = tx.QueryRow(ctx, `SELECT id::text,order_id::text,provider,merchant,coalesce(bank_id,''),bath_id,amount_kopecks,refund_target,bank_refunded,deadline,register_started,coalesce(refund_inflight,0),part,move_hash FROM attempts WHERE next_check<=now() ORDER BY next_check LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&j.id, &j.order, &j.mode, &j.user, &j.bank, &j.bath, &j.amount, &j.target, &j.refunded, &j.deadline, &j.started, &j.inflight, &j.part, &j.moveHash)
	if err != nil {
		return err
	}
	a, ok := s.Accounts[j.bath]
	if !ok || a.User != j.user || a.Mode != j.mode {
		return j.finish(ctx, tx, "config", "blocked", 60)
	}
	// Commit the dispatch marker before sending credentials. A crash during
	// register.do must resume with a read-only lookup, never a new charge.
	if j.mode == "alfa_test" && j.bank == "" && !j.started && time.Until(j.deadline) >= time.Second {
		if _, err = tx.Exec(ctx, "UPDATE attempts SET register_started=true,next_check=now()+interval '15 seconds' WHERE id=$1", j.id); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		client := a.Client()
		if a.LocalPolling {
			// The browser retains the order credential in its session. Never
			// put a token or a payment decision into the return URL.
			client.Return += j.order
		}
		reg, regErr := client.Register(ctx, acquiring.Request{Number: strings.ReplaceAll(j.id, "-", ""), Amount: j.amount, Deadline: j.deadline})
		tx, err = s.DB.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		if err = tx.QueryRow(ctx, "SELECT id::text FROM attempts WHERE id=$1 AND bank_id IS NULL AND outcome='unknown' FOR UPDATE", j.id).Scan(&j.id); err != nil {
			return err
		}
		return j.recordRegistration(ctx, tx, reg, regErr)
	}
	return j.run(ctx, tx, a.Client())
}
func (j job) finish(ctx context.Context, tx pgx.Tx, op, result string, delay int) error {
	_, err := tx.Exec(ctx, `UPDATE attempts SET next_check=case when $2::int>0 then clock_timestamp()+make_interval(secs=>$2::int) end WHERE id=$1`, j.id, delay)
	if err != nil {
		return err
	}
	if result != "waiting" {
		amount := j.amount
		if op == "refund" {
			amount = j.target - j.refunded
		}
		_, err = tx.Exec(ctx, `INSERT INTO bank_operations(attempt_id,operation,result,amount_kopecks) VALUES($1,$2,$3,$4)`, j.id, op, result, amount)
		if err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
func (j job) emit(ctx context.Context, tx pgx.Tx, outcome string, paid *time.Time) error {
	_, err := tx.Exec(ctx, `UPDATE attempts SET outcome=$2,form_url=NULL,updated_at=now() WHERE id=$1`, j.id, outcome)
	if err != nil {
		return err
	}
	err = platform.Emit(ctx, tx, "payment.result", j.order, platform.PaymentResult{MoveHash: j.moveHash, Part: j.part, PaymentID: j.id, OrderID: j.order, Amount: j.amount, Currency: "RUB", Outcome: outcome, DepositedAt: paid})
	if err != nil {
		return err
	}
	return j.finish(ctx, tx, "status", outcome, 0)
}

// The extended status response may omit orderId. The client always requests
// by the immutable bank ID, and orderNumber must match this attempt as well.
func (j job) matches(st acquiring.Status) bool {
	return st.State != nil && st.Currency == acquiring.RubleCode(j.mode) && st.Amount == j.amount &&
		st.Number == strings.ReplaceAll(j.id, "-", "") && j.bank != "" && (st.ID == "" || st.ID == j.bank)
}

// Alfa may settle a single full refund as a reversal. In that case the
// deposited and refunded amounts are both zero. Never infer a partial
// return or settle a reversal that we did not request.
func (j job) fullReversal(st acquiring.Status) bool {
	info := st.Info
	return j.mode == "alfa_test" && j.amount > 0 && j.target == j.amount && j.inflight == j.target && j.refunded == 0 &&
		j.matches(st) && *st.State == 3 && info != nil && info.State == "REVERSED" && info.Refunded == 0 &&
		info.Approved != nil && *info.Approved == 0 && info.Deposited != nil && *info.Deposited == 0
}

func (j job) recordRegistration(ctx context.Context, tx pgx.Tx, reg acquiring.Registration, err error) error {
	if err != nil {
		return j.finish(ctx, tx, "register", "uncertain", 5)
	}
	_, err = tx.Exec(ctx, "UPDATE attempts SET bank_id=$2,form_url=$3,updated_at=now() WHERE id=$1", j.id, reg.OrderID, reg.FormURL)
	if err != nil {
		return err
	}
	return j.finish(ctx, tx, "register", "ok", 4)
}

func (j job) run(ctx context.Context, tx pgx.Tx, p acquiring.Provider) error {
	number := strings.ReplaceAll(j.id, "-", "")
	if j.bank == "" && j.started {
		lookup, ok := p.(interface {
			Lookup(context.Context, string) (acquiring.Status, error)
		})
		if !ok {
			return j.finish(ctx, tx, "lookup", "blocked", 60)
		}
		st, err := lookup.Lookup(ctx, number)
		// No bank ID or payment form was ever saved. Only close an expired
		// UAT registration on an explicit not-found reply, never on a timeout.
		if j.mode == "alfa_test" && j.target == 0 && errors.Is(err, acquiring.ErrOrderNotFound) && time.Now().After(j.deadline.Add(time.Minute)) {
			return j.emit(ctx, tx, "declined", nil)
		}
		if err != nil {
			return j.finish(ctx, tx, "lookup", "uncertain", 60)
		}
		j.bank = st.ID
		if !j.matches(st) {
			return j.finish(ctx, tx, "lookup", "mismatch", 60)
		}
		if _, err = tx.Exec(ctx, "UPDATE attempts SET bank_id=$2,updated_at=now() WHERE id=$1", j.id, j.bank); err != nil {
			return err
		}
		// Re-check via orderId before publishing any result.
		return j.finish(ctx, tx, "lookup", "recovered", 1)
	}
	if j.bank == "" {
		if time.Until(j.deadline) < time.Second {
			return j.emit(ctx, tx, "declined", nil)
		}
		if j.mode == "alfa_test" {
			return j.finish(ctx, tx, "register", "blocked", 5)
		}
		reg, err := p.Register(ctx, acquiring.Request{Number: number, Amount: j.amount, Deadline: j.deadline})
		return j.recordRegistration(ctx, tx, reg, err)
	}
	st, err := p.Status(ctx, j.bank)
	if err != nil {
		return j.finish(ctx, tx, "status", "unavailable", 10)
	}
	if !j.matches(st) {
		return j.finish(ctx, tx, "status", "mismatch", 60)
	}
	if j.target > 0 {
		if j.fullReversal(st) {
			if _, err = tx.Exec(ctx, "UPDATE attempts SET bank_refunded=refund_target,refund_inflight=NULL,updated_at=now() WHERE id=$1", j.id); err != nil {
				return err
			}
			return j.finish(ctx, tx, "refund", "reversed", 0)
		}
		if st.Info == nil || (*st.State != 2 && *st.State != 4) || st.Info.Refunded < j.refunded || st.Info.Refunded > j.target {
			return j.finish(ctx, tx, "refund", "mismatch", 60)
		}
		// Freeze the cumulative boundary before the HTTP call. A second refund
		// may raise target while the first response is missing.
		if j.inflight > 0 && st.Info.Refunded != j.refunded && st.Info.Refunded != j.inflight {
			return j.finish(ctx, tx, "refund", "mismatch", 60)
		}
		if st.Info.Refunded != j.refunded {
			_, err = tx.Exec(ctx, "UPDATE attempts SET bank_refunded=$2,refund_inflight=NULL,updated_at=now() WHERE id=$1", j.id, st.Info.Refunded)
			if err != nil {
				return err
			}
			delay := 0
			if st.Info.Refunded < j.target {
				delay = 1
			}
			return j.finish(ctx, tx, "status", "refunded", delay)
		}
		if j.inflight == 0 {
			_, err = tx.Exec(ctx, "UPDATE attempts SET refund_inflight=refund_target WHERE id=$1", j.id)
			if err != nil {
				return err
			}
			return j.finish(ctx, tx, "refund", "queued", 1)
		}
		j.target = j.inflight
		key := platform.Hash(j.id + ":" + strconv.FormatInt(j.inflight, 10))[:30]
		if err = p.Refund(ctx, j.bank, j.inflight-j.refunded, key); err != nil {
			return j.finish(ctx, tx, "refund", "uncertain", 10)
		}
		return j.finish(ctx, tx, "refund", "submitted", 2)
	}
	switch *st.State {
	case 2:
		if st.Info != nil && st.Info.Refunded != 0 {
			return j.finish(ctx, tx, "status", "mismatch", 60)
		}
		var paid *time.Time
		if st.Deposited > 0 {
			t := time.UnixMilli(st.Deposited)
			if t.After(time.Now()) {
				return j.finish(ctx, tx, "status", "clock_skew", 10)
			}
			paid = &t
		}
		return j.emit(ctx, tx, "success", paid)
	case 3, 6:
		return j.emit(ctx, tx, "declined", nil)
	case 0, 5: // Registered or awaiting the 3-D Secure challenge.
		if time.Now().After(j.deadline.Add(time.Minute)) {
			return j.finish(ctx, tx, "status", "expired_unconfirmed", 300)
		}
		return j.finish(ctx, tx, "status", "waiting", 5)
	default:
		return j.finish(ctx, tx, "status", "review", 60)
	}
}
