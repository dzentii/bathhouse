package booking

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/smtp"
	"net/textproto"
	"os"
	"regexp"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
)

var emailAddress = regexp.MustCompile("^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$")

func validMail(email string) bool {
	local, _, _ := strings.Cut(email, "@")
	return len(email) <= 254 && len(local) <= 64 && !strings.HasPrefix(local, ".") && !strings.HasSuffix(local, ".") && !strings.Contains(local, "..") && emailAddress.MatchString(email)
}

func (s *Service) mailEnabled() bool {
	return (s.Config.Env == "development" || s.Config.Env == "test") && os.Getenv("BANYA_MAILPIT") == "1"
}

func (s *Service) mailHistory(w http.ResponseWriter, r *http.Request) {
	o, err := getOrder(r.Context(), s.DB, chi.URLParam(r, "orderID"), false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	s.decorate(&o)
	rows, err := s.DB.Query(r.Context(), `SELECT kind,state,attempts,created_at,sent_at,CASE WHEN state='pending' THEN next_try END FROM order_mail WHERE order_id=$1 ORDER BY id DESC LIMIT 25`, o.ID)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var kind, state string
		var attempts int
		var created time.Time
		var sent, next *time.Time
		if err = rows.Scan(&kind, &state, &attempts, &created, &sent, &next); err != nil {
			platform.Fail(w, err)
			return
		}
		items = append(items, map[string]any{"kind": kind, "state": state, "attempts": attempts, "created_at": created, "sent_at": sent, "next_try": next})
	}
	if err = rows.Err(); err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"enabled": s.mailEnabled(), "can_resend": s.canResend(o), "items": items})
}

func (s *Service) canResend(o Order) bool {
	return s.mailEnabled() && validMail(o.Buyer.Email) && o.TicketURL != "" && o.ServerTime.Before(o.Selection.EndsAt)
}

func (s *Service) resendMail(w http.ResponseWriter, r *http.Request) {
	if err := platform.Decode(w, r, &struct{}{}); err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	o, err := getOrder(ctx, tx, chi.URLParam(r, "orderID"), true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	actor := "staff:" + platform.CurrentAdmin(ctx).ID
	if platform.CurrentAdmin(ctx).ID == "" {
		v := visitorFrom(ctx).ID
		if v == "" || v != o.VisitorID {
			platform.Fail(w, platform.Err(404, "not_found", "Заказ не найден"))
			return
		}
		actor = "visitor:" + v
	}
	op, err := platform.LoadOperation(r, tx, "mail:"+o.ID+":"+actor, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	s.decorate(&o)
	if !s.canResend(o) {
		platform.Fail(w, platform.Conflict("mail_unavailable", "Для отправки нужны действующий билет, адрес в заказе и включённая почта"))
		return
	}
	var blocked bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM order_mail WHERE order_id=$1 AND (state='pending' OR (kind='resend' AND created_at>now()-interval '1 minute')))`, o.ID).Scan(&blocked)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if blocked {
		platform.Fail(w, platform.Conflict("mail_pending", "Отправка уже запрошена. Повторите через минуту"))
		return
	}
	if _, err = tx.Exec(ctx, "INSERT INTO order_mail(order_id,kind,actor) VALUES($1,'resend',$2)", o.ID, actor); err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 202, map[string]bool{"queued": true})
}

type mailJob struct {
	id       int64
	kind     string
	amount   int64
	attempts int
}

func (s *Service) runMail(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			work, cancel := context.WithTimeout(ctx, 15*time.Second)
			err := s.processMail(work, deliverLocal)
			cancel()
			if err != nil {
				timer.Reset(time.Second)
			} else {
				timer.Reset(50 * time.Millisecond)
			}
		}
	}
}

func (s *Service) processMail(ctx context.Context, send func(context.Context, string, []byte) error) error {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var j mailJob
	var id string
	// Lock the order before the job, just like refund and transfer transactions.
	err = tx.QueryRow(ctx, `SELECT m.id,m.order_id::text,m.kind,m.amount,m.attempts FROM order_mail m JOIN orders o ON o.id=m.order_id WHERE m.state='pending' AND m.next_try<=now() ORDER BY m.next_try,m.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED`).Scan(&j.id, &id, &j.kind, &j.amount, &j.attempts)
	if err != nil {
		return err
	}
	o, err := getOrder(ctx, tx, id, false)
	if err != nil {
		return err
	}
	s.decorate(&o)
	state := "cancelled"
	if validMail(o.Buyer.Email) && (j.kind == "refund" || (o.Status == "confirmed" && o.ServerTime.Before(o.Selection.EndsAt) && (o.TicketURL != "" || o.due() > 0))) {
		var pdf []byte
		if o.TicketURL != "" && o.ServerTime.Before(o.Selection.EndsAt) {
			var t Ticket
			t, err = s.readTicket(ctx, tx, s.ticketToken(o.ID, o.Generation))
			if err == nil {
				t.BuyerName = o.Buyer.Name
				pdf, err = ticketPDFContext(ctx, t)
			}
		}
		if err == nil {
			err = send(ctx, o.Buyer.Email, j.message(o, pdf))
		}
		j.attempts++
		state = "sent"
		if err != nil {
			state = "pending"
			if j.attempts >= 5 {
				state = "failed"
			}
		}
	}
	tag, err := tx.Exec(ctx, `UPDATE order_mail SET state=$2,attempts=$3,sent_at=CASE WHEN $2='sent' THEN clock_timestamp() END,next_try=clock_timestamp()+$4*interval '1 second' WHERE id=$1 AND state='pending'`, j.id, state, j.attempts, 10*(1<<j.attempts))
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("mail job changed")
	}
	return tx.Commit(ctx)
}

func (j mailJob) message(o Order, pdf []byte) []byte {
	q := o.Quote
	title := map[string]string{"ticket": "Ваш билет", "balance": "Доплата получена", "deposit": "Предоплата получена", "move": "Посещение перенесено", "reissue": "Билет перевыпущен", "refund": "Возврат по заказу", "resend": "Копия билета"}[j.kind]
	var labels []string
	for i, r := range q.Resources {
		returned := false
		for _, n := range o.Returned {
			if n == i+1 {
				returned = true
				break
			}
		}
		if !returned {
			labels = append(labels, r.Label)
		}
	}
	body := fmt.Sprintf("%s, здравствуйте!\n%s\nЗаказ %s\n%s, %s\n%s\n%s — %s (Екатеринбург)\n", o.Buyer.Name, title, o.Number, q.BathName, q.DepartmentName, q.BathAddress, q.StartsAt.In(Location).Format("02.01.2006 15:04"), q.EndsAt.In(Location).Format("02.01.2006 15:04"))
	if len(labels) > 0 {
		body += "Места: " + strings.Join(labels, ", ") + "\n"
	}
	if j.kind == "refund" || j.amount > 0 {
		body += "Сумма возврата: " + money(j.amount) + " ₽\n"
	}
	if o.due() > 0 {
		body += "Предоплата: " + money(o.DepositPaid) + " ₽. Осталось доплатить: " + money(o.due()) + " ₽. Билет придёт после доплаты.\n"
	}
	if len(pdf) > 0 {
		body += "Используйте актуальный билет с QR-кодом во вложении.\n"
	}
	body += "Тестовый стенд. Это письмо не является кассовым чеком."
	var b bytes.Buffer
	mw := multipart.NewWriter(&b)
	fmt.Fprintf(&b, "From: tickets@banya.test\r\nTo: %s\r\nSubject: %s\r\nDate: %s\r\nMessage-ID: <%d.%s@banya.test>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=%q\r\n\r\n", o.Buyer.Email, mime.BEncoding.Encode("UTF-8", "[Тест] "+title), time.Now().Format(time.RFC1123Z), j.id, o.ID, mw.Boundary())
	part := func(typ, disposition string, data []byte) {
		h := textproto.MIMEHeader{"Content-Type": {typ}, "Content-Transfer-Encoding": {"base64"}}
		if disposition != "" {
			h.Set("Content-Disposition", disposition)
		}
		w, _ := mw.CreatePart(h)
		for len(data) > 0 {
			n := min(len(data), 57)
			fmt.Fprint(w, base64.StdEncoding.EncodeToString(data[:n]), "\r\n")
			data = data[n:]
		}
	}
	part("text/plain; charset=UTF-8", "", []byte(body))
	if len(pdf) > 0 {
		part("application/pdf", `attachment; filename="ticket.pdf"`, pdf)
	}
	mw.Close()
	return b.Bytes()
}

func deliverLocal(ctx context.Context, to string, data []byte) error {
	d := net.Dialer{Timeout: 2 * time.Second}
	conn, err := d.DialContext(ctx, "tcp", "mailpit:1025")
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	c, err := smtp.NewClient(conn, "mailpit")
	if err != nil {
		return err
	}
	defer c.Close()
	if err = c.Mail("tickets@banya.test"); err != nil {
		return err
	}
	if err = c.Rcpt(to); err != nil {
		return err
	}
	w, err := c.Data()
	if err != nil {
		return err
	}
	if _, err = w.Write(data); err != nil {
		return err
	}
	return w.Close()
}
