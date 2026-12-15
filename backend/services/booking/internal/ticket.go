package booking

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"banya.local/backend/assets/fonts"
	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/signintech/gopdf"
	"github.com/skip2/go-qrcode"
)

const ticketWarning = "Тестовый билет: не является чеком, подтверждением реальной оплаты или разрешением на фактический проход."

type Ticket struct {
	Generation       int        `json:"-"`
	Manual           string     `json:"manual_code,omitempty"`
	Refunded         int64      `json:"refunded_kopecks,omitempty"`
	Returned         []int      `json:"returned_seats,omitempty"`
	Passes           []SeatPass `json:"seat_passes,omitempty"`
	SeatIndex        int        `json:"seat_index,omitempty"`
	State            string     `json:"admission_state,omitempty"`
	Opens            *time.Time `json:"entry_opens_at,omitempty"`
	VerificationCode string     `json:"verification_code,omitempty"`
	OrderID          string     `json:"order_id"`
	Status           string     `json:"status"`
	PaidAt           time.Time  `json:"paid_at"`
	TestMode         bool       `json:"test_mode"`
	Warning          string     `json:"warning"`
	Visit            Quote      `json:"visit"`
}

func (s *Service) loadTicket(ctx context.Context, token string) (Ticket, error) {
	t := Ticket{Status: "confirmed", TestMode: true, Warning: ticketWarning}
	if len(token) != 64 {
		return t, platform.Err(404, "not_found", "Билет не найден")
	}
	err := s.DB.QueryRow(ctx, "SELECT id::text,quote,coalesce(balance_paid_at,confirmed_at),returned_seats,refunded_kopecks,ticket_generation FROM orders o WHERE "+settledForEntry+" AND ticket_hash=$1 AND (cardinality(returned_seats)=0 OR cardinality(returned_seats)<jsonb_array_length(quote->'resources')) AND status='confirmed' AND ticket_expires_at>clock_timestamp()", platform.Hash(token)).Scan(&t.OrderID, &t.Visit, &t.PaidAt, &t.Returned, &t.Refunded, &t.Generation)
	if errors.Is(err, pgx.ErrNoRows) {
		err = platform.Err(404, "not_found", "Билет не найден")
	}
	if err == nil {
		if len(t.Returned) == 0 {
			t.VerificationCode = s.passCode(t.OrderID, 0, t.Generation)
			t.Manual = s.manualCode(t.OrderID, 0, t.Generation)
		}
		s.addPasses(&t)
	}
	return t, err
}

// Separate purpose from the public ticket bearer. Scanning is read-only.
func (s *Service) verificationCode(id string) string {
	return "BAN1." + id + "." + capability(id, s.Config.TicketKey, "verify-test-ticket")
}
func (s *Service) verifyTicket(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Bath       *int32  `json:"bath_id" validate:"omitempty,min=1"`
		Department *string `json:"department_id" validate:"omitempty,min=1,max=80"`
		Code       string  `json:"code" validate:"required,max=128"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	missing := platform.Err(404, "not_found", "Билет не найден")
	ref, resolveErr := s.resolvePass(r.Context(), in.Code, in.Bath, in.Department)
	if resolveErr != nil {
		platform.Fail(w, resolveErr)
		return
	}
	id, index := ref.id, ref.index
	var opens, now, end time.Time
	var entered, exited, other bool
	ctx := r.Context()
	var bath int32
	var visit Quote
	var paid time.Time
	err := s.DB.QueryRow(ctx, `SELECT d.bath_id,o.quote,coalesce(o.balance_paid_at,o.confirmed_at),o.starts_at-d.entry_lead_minutes*interval '1 minute',statement_timestamp(),o.ends_at,
 EXISTS(SELECT FROM ticket_visits WHERE order_id=o.id AND seat_index=$3),
 EXISTS(SELECT FROM ticket_visits WHERE order_id=o.id AND seat_index=$3 AND exited_at IS NOT NULL),
 EXISTS(SELECT FROM ticket_visits WHERE order_id=o.id AND (seat_index=0)<>($3::int=0))
 FROM orders o JOIN departments d ON d.id=o.department_id
 WHERE o.id=$1 AND ($4::integer IS NULL OR d.bath_id=$4) AND ($5::text IS NULL OR d.id=$5) AND o.status='confirmed' AND `+settledForEntry+` AND o.ticket_hash=$2 AND (NOT ($3=ANY(o.returned_seats) OR ($3=0 AND cardinality(o.returned_seats)>0)) OR EXISTS(SELECT FROM ticket_visits WHERE order_id=o.id AND seat_index=$3 AND exited_at IS NULL)) AND o.ticket_expires_at>clock_timestamp()`, id, platform.Hash(s.ticketToken(id, ref.generation)), index, in.Bath, in.Department).Scan(&bath, &visit, &paid, &opens, &now, &end, &entered, &exited, &other)
	if err == pgx.ErrNoRows || err == nil && (!platform.CurrentAdmin(ctx).CanAccessBath(bath) || index > len(visit.Resources) || (len(visit.Groups) > 0 && index > len(visit.Groups))) {
		err = missing
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, Ticket{SeatIndex: index, Opens: &opens, State: passState(now, opens, end, entered, exited, other), OrderID: id, Status: "confirmed", PaidAt: paid, TestMode: true, Warning: ticketWarning, Visit: visit})
}

type ticketLayout struct {
	pdf    gopdf.GoPdf
	y      float64
	page   int
	ctx    context.Context
	widths map[string]map[rune]float64
}

func (p *ticketLayout) footer() error {
	if err := p.pdf.SetFont("text", "", 9); err != nil {
		return err
	}
	p.pdf.SetTextColor(100, 100, 100)
	p.pdf.SetXY(42, 806)
	return p.pdf.Cell(nil, fmt.Sprintf("Тестовый режим | Не является чеком или пропуском | Страница %d", p.page))
}
func (p *ticketLayout) newPage() error {
	if p.page > 0 {
		if err := p.footer(); err != nil {
			return err
		}
	}
	p.pdf.AddPage()
	p.page++
	p.y = 44
	return nil
}
func (p *ticketLayout) write(text string, size int, bold bool) error {
	font := "text"
	if bold {
		font = "bold"
	}
	if err := p.pdf.SetFont(font, "", size); err != nil {
		return err
	}
	p.pdf.SetTextColor(32, 43, 53)
	key := fmt.Sprintf("%s:%d", font, size)
	if p.widths == nil {
		p.widths = map[string]map[rune]float64{}
	}
	widths := p.widths[key]
	if widths == nil {
		widths = map[rune]float64{}
		p.widths[key] = widths
	}
	line := make([]rune, 0, 128)
	measures := make([]float64, 0, 128)
	total := float64(0)
	flush := func() error {
		if err := p.ctx.Err(); err != nil {
			return err
		}
		if p.y+float64(size)+6 > 775 {
			if err := p.newPage(); err != nil {
				return err
			}
			if err := p.pdf.SetFont(font, "", size); err != nil {
				return err
			}
			p.pdf.SetTextColor(32, 43, 53)
		}
		p.pdf.SetXY(42, p.y)
		if err := p.pdf.Cell(nil, string(line)); err != nil {
			return err
		}
		p.y += float64(size) + 6
		return nil
	}
	for _, r := range text {
		if err := p.ctx.Err(); err != nil {
			return err
		}
		if r == '\n' {
			if err := flush(); err != nil {
				return err
			}
			line = line[:0]
			measures = measures[:0]
			total = 0
			continue
		}
		width, ok := widths[r]
		if !ok {
			var err error
			width, err = p.pdf.MeasureTextWidth(string(r))
			if err != nil {
				return err
			}
			if len(widths) < 4096 {
				widths[r] = width
			}
		}
		if total+width > 510 && len(line) > 0 {
			split := -1
			for i := len(line) - 1; i > 0; i-- {
				if line[i] == ' ' {
					split = i
					break
				}
			}
			if split > 0 {
				tail := append([]rune(nil), line[split+1:]...)
				tailWidths := append([]float64(nil), measures[split+1:]...)
				line = line[:split]
				if err := flush(); err != nil {
					return err
				}
				line = append(line[:0], tail...)
				measures = append(measures[:0], tailWidths...)
				total = 0
				for _, v := range measures {
					total += v
				}
			} else {
				if err := flush(); err != nil {
					return err
				}
				line = line[:0]
				measures = measures[:0]
				total = 0
			}
		}
		if r == ' ' && len(line) == 0 {
			continue
		}
		line = append(line, r)
		measures = append(measures, width)
		total += width
	}
	if len(line) > 0 || text == "" {
		return flush()
	}
	return nil
}

func ticketPDF(t Ticket) ([]byte, error) { return ticketPDFContext(context.Background(), t) }
func ticketPDFContext(ctx context.Context, t Ticket) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p := ticketLayout{ctx: ctx}
	p.pdf.Start(gopdf.Config{PageSize: *gopdf.PageSizeA4})
	p.pdf.SetNoCompression()
	if err := p.pdf.AddTTFFontData("text", fonts.Regular); err != nil {
		return nil, err
	}
	if err := p.pdf.AddTTFFontData("bold", fonts.Bold); err != nil {
		return nil, err
	}
	if err := p.newPage(); err != nil {
		return nil, err
	}
	drawCode := func(code string) error {
		data, err := qrcode.Encode(code, qrcode.Medium, -6)
		if err != nil {
			return err
		}
		holder, err := gopdf.ImageHolderByBytes(data)
		if err != nil {
			return err
		}
		if err = p.pdf.ImageByHolder(holder, 426, 32, &gopdf.Rect{W: 124, H: 124}); err != nil {
			return err
		}
		return nil
	}
	if t.VerificationCode != "" && len(t.Passes) == 0 {
		if err := drawCode(t.VerificationCode); err != nil {
			return nil, err
		}
	}
	type row struct {
		text string
		size int
		bold bool
	}
	q := t.Visit
	rows := []row{{"САНДУНОВСКИЕ БАНИ", 20, true}, {"ТЕСТОВЫЙ ЭЛЕКТРОННЫЙ БИЛЕТ", 14, true}, {"Заказ: " + t.OrderID, 10, false}, {"", 6, false}, {q.BathName, 14, true}, {q.BathAddress, 11, false}, {q.DepartmentName, 12, true}, {"Начало: " + q.StartsAt.In(Location).Format("02.01.2006 15:04") + " (Екатеринбург)", 11, false}, {"Окончание: " + q.EndsAt.In(Location).Format("02.01.2006 15:04"), 11, false}, {"", 6, false}}
	if t.Manual != "" && len(t.Passes) == 0 {
		rows = append(rows, row{"Код для ручного ввода " + printCode(t.Manual), 11, true})
	}
	labels := make([]string, 0, len(q.Resources))
	for i, r := range q.Resources {
		if slices.Contains(t.Returned, i+1) {
			continue
		}
		labels = append(labels, r.Label)
	}
	resourceTitle := "Места: "
	if q.Mode == "info" {
		resourceTitle = "Без выбора места"
	}
	if q.Mode == "sauna" {
		resourceTitle = "Сауна целиком: "
	}
	if len(t.Returned) > 0 {
		rows = append(rows,
			row{"Частичный возврат. Показаны действующие места.", 10, true},
			row{fmt.Sprintf("Возвращено %s RUB. Осталось мест %d на сумму %s RUB.", money(t.Refunded), len(labels), money(q.Amount-t.Refunded)), 11, true},
			row{"Ниже приведены состав гостей и расчёт исходного заказа.", 10, false})
	}
	rows = append(rows, row{resourceTitle + strings.Join(labels, ", "), 11, true}, row{"СОСТАВ ГОСТЕЙ", 12, true})
	for _, g := range q.Guests {
		label := fmt.Sprintf("Взрослые: %d", g.Count)
		if g.Age < 18 {
			label = fmt.Sprintf("Дети (полных лет: %d): %d", g.Age, g.Count)
		}
		rows = append(rows, row{label, 11, false})
	}
	rows = append(rows, row{"", 6, false}, row{"РАСЧЁТ СТОИМОСТИ", 12, true})
	for _, line := range q.Lines {
		text := fmt.Sprintf("%s; количество: %d; ставка: %s RUB", line.Description, line.Count, money(line.Rate))
		if q.Mode == "sauna" {
			text += fmt.Sprintf("/час; период: %d мин.", line.Minutes)
		}
		rows = append(rows, row{text, 10, false}, row{"Правило тарифа: " + line.TariffID, 9, false})
	}
	rows = append(rows, row{"", 6, false}, row{"Полная тестовая сумма: " + money(q.Amount) + " RUB", 14, true}, row{"Тестовая оплата подтверждена: " + t.PaidAt.In(Location).Format("02.01.2006 15:04"), 10, false}, row{"", 6, false}, row{ticketWarning, 11, true}, row{"Ребёнок без отдельного места не получает дополнительный номер места.", 10, false})
	for i, r := range rows {
		if i == 4 && t.VerificationCode != "" && p.y < 160 {
			p.y = 160
		}
		if err := p.write(r.text, r.size, r.bold); err != nil {
			return nil, err
		}
	}
	for _, pass := range t.Passes {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if err := p.newPage(); err != nil {
			return nil, err
		}
		if err := drawCode(pass.Code); err != nil {
			return nil, err
		}
		title, places := "БИЛЕТ НА ОДНО МЕСТО", "Место "+pass.Label
		if len(q.Groups) > 0 {
			group := q.Groups[pass.Index-1]
			title = fmt.Sprintf("ВХОД ВМЕСТЕ · ГОСТЕЙ %d", group.Guests)
			labels := []string{}
			for _, seat := range group.Seats {
				labels = append(labels, q.Resources[seat-1].Label)
			}
			places = "Места " + strings.Join(labels, ", ")
		}
		if err := p.write(title, 16, true); err != nil {
			return nil, err
		}
		p.y = 165
		for _, txt := range []string{places, "Код для ручного ввода " + printCode(pass.Manual), q.BathName, q.BathAddress, q.DepartmentName, q.StartsAt.In(Location).Format("02.01.2006 15:04") + " – " + q.EndsAt.In(Location).Format("15:04"), "Заказ " + t.OrderID, ticketWarning} {
			if err := p.write(txt, 12, false); err != nil {
				return nil, err
			}
		}
	}
	if err := p.footer(); err != nil {
		return nil, err
	}
	return p.pdf.GetBytesPdfReturnErr()
}
func money(value int64) string { return fmt.Sprintf("%d,%02d", value/100, value%100) }
func (s *Service) downloadTicket(w http.ResponseWriter, r *http.Request) {
	t, err := s.loadTicket(r.Context(), chi.URLParam(r, "token"))
	if err != nil {
		platform.Fail(w, err)
		return
	}
	data, err := s.cachedPDF(r.Context(), t)
	if err != nil {
		w.Header().Set("Retry-After", "1")
		platform.Fail(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Content-Disposition", `attachment; filename="ticket-`+t.OrderID+`.pdf"`)
	// PaidAt does not change on refunds. Do not validate an obsolete PDF
	// against that timestamp, even if the client sends If-Modified-Since.
	http.ServeContent(w, r, "ticket.pdf", time.Time{}, bytes.NewReader(data))
}
