package booking

import (
	"bytes"
	"context"
	"encoding/csv"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

// A payment, a balance, a surcharge and a refund fall on their own business
// dates. Withholding is already included in gross minus actual refunds.
const moneyEvents = `WITH ` + reportDepartments + `, movements AS (
 SELECT id AS order_id,department_id,confirmed_at AS at,shift_id,
 CASE WHEN booking_source='web' THEN 'web' ELSE test_tender END AS method,
 CASE WHEN deposit_paid_kopecks>0 THEN 'deposit' ELSE 'ticket' END AS kind,
 coalesce(nullif(deposit_paid_kopecks,0),` + originalReceipt + `) AS gross,0::bigint AS refund,0::bigint AS withheld,'' AS reason, id AS operation_id,0 AS seat
 FROM orders o WHERE pass_id IS NULL AND status='confirmed' AND booking_source IN ('web','cashier') AND confirmed_at>=$1 AND confirmed_at<$2
 UNION ALL SELECT id,department_id,sold_at,shift_id,tender,kind,amount,0,0,name||' × '||quantity,id,0
 FROM extra_sales WHERE sold_at>=$1 AND sold_at<$2
 UNION ALL SELECT o.id,o.department_id,x.created_at,x.shift_id,x.method,CASE WHEN x.difference>0 THEN 'move_charge' ELSE 'move_refund' END,
 greatest(x.difference,0),greatest(-x.difference,0),0,'',x.id,0 FROM move_adjustments x JOIN orders o ON o.id=x.order_id WHERE x.created_at>=$1 AND x.created_at<$2
 UNION ALL SELECT id,department_id,balance_paid_at,NULL,'web','balance',amount_kopecks+move_refund_kopecks-move_paid_kopecks-deposit_paid_kopecks,0,0,'',id,0
 FROM orders WHERE balance_paid_at>=$1 AND balance_paid_at<$2
 UNION ALL SELECT o.id,o.department_id,x.confirmed_at,x.shift_id,x.test_tender,'overtime',x.amount_kopecks,0,0,'',o.id,x.seat_index
 FROM overtime_sales x JOIN orders o ON o.id=x.order_id WHERE x.confirmed_at>=$1 AND x.confirmed_at<$2
 UNION ALL SELECT o.id,o.department_id,x.created_at,x.shift_id,x.method,'refund',0,x.amount_kopecks,x.withheld_kopecks,x.reason,x.id,0
 FROM test_refunds x JOIN orders o ON o.id=x.order_id WHERE x.created_at>=$1 AND x.created_at<$2
 ), entries AS (
 SELECT m.*,d.bath_id,s.register_number,to_char(m.at AT TIME ZONE 'Asia/Yekaterinburg','YYYY-MM-DD') AS day,
 CASE WHEN m.method='web' THEN m.shift_id IS NULL
 ELSE s.id IS NOT NULL AND m.method IN ('cash','card') AND s.bath_id=d.bath_id AND m.at>=s.opened_at AND (s.closed_at IS NULL OR m.at<=s.closed_at) END AS valid_shift
 FROM movements m JOIN departments_in_scope d ON d.id=m.department_id LEFT JOIN cash_shifts s ON s.id=m.shift_id
 ) `

func reportArgs(ctx context.Context, from, until time.Time, f reportFilters) []any {
	a := platform.CurrentAdmin(ctx)
	return []any{from, until, a.RestrictedBaths(), a.BathIDs, f.bathID, f.departmentID}
}

type turnover struct {
	Gross    int64 `json:"gross_kopecks"`
	Refund   int64 `json:"refunded_kopecks"`
	Withheld int64 `json:"withheld_kopecks"`
	Net      int64 `json:"net_kopecks"`
	Web      int64 `json:"web_net_kopecks"`
	Cash     int64 `json:"cash_net_kopecks"`
	Card     int64 `json:"card_net_kopecks"`
	Extra    int64 `json:"overtime_kopecks"`
	ShiftNet int64 `json:"shift_net_kopecks"`
	Gap      int64 `json:"unmatched_net_kopecks"`
	Invalid  int64 `json:"unmatched_count"`
}
type moneyGroup struct {
	Register   *int32 `json:"register_number,omitempty"`
	Day        string `json:"date"`
	Bath       int32  `json:"bath_id"`
	Department string `json:"department_id"`
	Shift      string `json:"shift_id"`
	Method     string `json:"method"`
	Kind       string `json:"kind"`
	Reason     string `json:"reason"`
	Valid      bool   `json:"valid_shift"`
	Count      int64  `json:"count"`
	Gross      int64  `json:"gross_kopecks"`
	Refund     int64  `json:"refunded_kopecks"`
	Withheld   int64  `json:"withheld_kopecks"`
}

func (t *turnover) add(x moneyGroup) {
	net := x.Gross - x.Refund
	t.Gross += x.Gross
	t.Refund += x.Refund
	t.Withheld += x.Withheld
	t.Net += net
	switch x.Method {
	case "cash":
		t.Cash += net
	case "card":
		t.Card += net
	case "web":
		t.Web += net
	}
	if x.Kind == "overtime" {
		t.Extra += x.Gross
	}
	if !x.Valid {
		t.Invalid += x.Count
		t.Gap += net
	} else if x.Method != "web" {
		t.ShiftNet += net
	}
}

func csvText(v string) string {
	clean := strings.TrimLeftFunc(v, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) })
	if clean != "" && strings.ContainsRune("=+-@＝＋－＠", []rune(clean)[0]) {
		return "'" + v
	}
	return v
}

func (s *Service) accountingCSV(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	from, to, err := parseReportPeriod(q)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	f, err := parseReportFilters(q)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	rows, err := s.DB.Query(ctx, moneyEvents+`SELECT at,bath_id,department_id,order_id::text,operation_id::text,seat,coalesce(shift_id::text,''),method,kind,reason,gross,refund,withheld,valid_shift,coalesce(register_number::text,'') FROM entries ORDER BY at,order_id,kind,operation_id,seat LIMIT 50001`, reportArgs(ctx, from, to.AddDate(0, 0, 1), f)...)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer rows.Close()
	var buf bytes.Buffer
	buf.WriteString("\ufeff")
	writer := csv.NewWriter(&buf)
	writer.Comma = ';'
	writer.UseCRLF = true
	_ = writer.Write([]string{"Время Екатеринбург", "Баня", "Отделение", "Заказ", "Операция", "Место", "Смена", "Метод", "Вид", "Причина", "Приход (коп.)", "Возврат (коп.)", "Удержано (коп.)", "Итого (коп.)", "Привязка корректна", "Режим", "Номер кассы", "Ключ строки"})
	n := 0
	num := func(v int64) string { return strconv.FormatInt(v, 10) }
	for rows.Next() {
		n++
		if n > 50000 || buf.Len() > 16<<20 {
			platform.Fail(w, platform.Err(413, "export_limit", "Сократите период или выберите отделение"))
			return
		}
		var at time.Time
		var bath, seat, gross, refund, withheld int64
		var register, department, order, operation, shift, method, kind, reason string
		var valid bool
		if err = rows.Scan(&at, &bath, &department, &order, &operation, &seat, &shift, &method, &kind, &reason, &gross, &refund, &withheld, &valid, &register); err != nil {
			platform.Fail(w, err)
			return
		}
		_ = writer.Write([]string{at.In(Location).Format(time.RFC3339Nano), num(bath), csvText(department), order, operation, num(seat), shift, csvText(method), kind, csvText(reason), num(gross), num(refund), num(withheld), num(gross - refund), strconv.FormatBool(valid), "TEST RUB", register, kind + ":" + operation + ":" + num(seat)})
	}
	if err = rows.Err(); err != nil {
		platform.Fail(w, err)
		return
	}
	writer.Flush()
	if err = writer.Error(); err != nil {
		platform.Fail(w, err)
		return
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", "attachment; filename=accounting-"+from.Format(time.DateOnly)+"-"+to.Format(time.DateOnly)+".csv")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(buf.Bytes())
}

func loadMoney(ctx context.Context, tx pgx.Tx, args []any) ([]moneyGroup, error) {
	rows, err := tx.Query(ctx, moneyEvents+`SELECT register_number,day,bath_id,department_id,coalesce(shift_id::text,''),method,kind,reason,valid_shift,count(*),sum(gross)::bigint,sum(refund)::bigint,sum(withheld)::bigint
 FROM entries GROUP BY 1,2,3,4,5,6,7,8,9 ORDER BY 2,3,4,5,6,7,8,9 LIMIT 20001`, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[moneyGroup])
}
