package booking

import (
	"context"
	"encoding/base32"
	"encoding/hex"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

// Generation zero preserves already distributed tickets and QR codes.
func (s *Service) ticketToken(id string, generation int) string {
	if generation == 0 {
		return capability(id, s.Config.TicketKey, "ticket")
	}
	return capability(id, s.Config.TicketKey, "ticket:"+strconv.Itoa(generation))
}

func (s *Service) passCode(id string, index, generation int) string {
	if generation == 0 {
		if index == 0 {
			return s.verificationCode(id)
		}
		return s.seatCode(id, index)
	}
	prefix := fmt.Sprintf("BAN3.%s.%d.%d", id, index, generation)
	return prefix + "." + capability(prefix, s.Config.TicketKey, "verify-reissued")
}

// Four bytes route to an indexed UUID range. The seat byte and the full
// order ID are authenticated by a separate 80-bit tag for this generation.
var manualEncoding = base32.NewEncoding("0123456789ABCDEFGHJKMNPQRSTVWXYZ").WithPadding(base32.NoPadding)

func (s *Service) manualCode(id string, index, generation int) string {
	u, err := uuid.Parse(id)
	if err != nil {
		return ""
	}
	tag, _ := hex.DecodeString(capability(fmt.Sprintf("%s:%d:%d", id, index, generation), s.Config.TicketKey, "manual-pass")[:20])
	var data [15]byte
	copy(data[:4], u[:4])
	data[4] = byte(index)
	copy(data[5:], tag)
	return manualEncoding.EncodeToString(data[:])
}

type passRef struct {
	id                string
	index, generation int
}

func (s *Service) resolvePass(ctx context.Context, code string, bath *int32, department *string) (passRef, error) {
	missing := platform.Err(404, "not_found", "Билет не найден")
	if strings.HasPrefix(code, "BAN3.") {
		p := strings.Split(code, ".")
		if len(p) != 5 || uuid.Validate(p[1]) != nil {
			return passRef{}, missing
		}
		i, e := strconv.Atoi(p[2])
		g, err := strconv.ParseInt(p[3], 10, 32)
		if e != nil || i < 0 || i > 100 || err != nil || g <= 0 || !platform.Equal(code, s.passCode(p[1], i, int(g))) {
			return passRef{}, missing
		}
		return passRef{p[1], i, int(g)}, nil
	}
	if id, i, ok := s.parsePass(code); ok {
		return passRef{id, i, 0}, nil
	}
	if bath == nil || department == nil || !platform.CurrentAdmin(ctx).CanAccessBath(*bath) {
		return passRef{}, missing
	}
	code = strings.ToUpper(strings.NewReplacer("-", "", " ", "").Replace(code))
	data, err := manualEncoding.DecodeString(code)
	if err != nil || len(data) != 15 || data[4] > 100 {
		return passRef{}, missing
	}
	var lo, hi uuid.UUID
	copy(lo[:4], data[:4])
	copy(hi[:4], data[:4])
	for i := 4; i < len(hi); i++ {
		hi[i] = 255
	}
	rows, err := s.DB.Query(ctx, `SELECT o.id::text,o.ticket_generation FROM orders o JOIN departments d ON d.id=o.department_id
 WHERE o.id BETWEEN $1 AND $2 AND d.bath_id=$3 AND d.id=$4 AND o.ticket_hash IS NOT NULL AND o.ticket_expires_at>clock_timestamp()`, lo.String(), hi.String(), *bath, *department)
	if err != nil {
		return passRef{}, err
	}
	defer rows.Close()
	for rows.Next() {
		ref := passRef{index: int(data[4])}
		if err = rows.Scan(&ref.id, &ref.generation); err != nil {
			return passRef{}, err
		}
		if platform.Equal(code, s.manualCode(ref.id, ref.index, ref.generation)) {
			return ref, nil
		}
	}
	if rows.Err() != nil {
		return passRef{}, rows.Err()
	}
	return passRef{}, missing
}

func (s *Service) reissueTicket(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Version int64 `json:"version" validate:"min=1"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	tx, _, o, err := s.lockedOrder(ctx, chi.URLParam(r, "orderID"), platform.Bearer(r), false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer tx.Rollback(ctx)
	op, err := platform.LoadOperation(r, tx, "ticket-reissue:"+o.ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	if in.Version != o.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Обновите заказ перед перевыпуском"))
		return
	}
	s.decorate(&o)
	if o.TicketURL == "" {
		platform.Fail(w, unavailableTicket())
		return
	}
	tag, err := tx.Exec(ctx, `UPDATE orders o SET ticket_hash=$2,ticket_generation=ticket_generation+1,version=version+1
 WHERE id=$1 AND booking_source='web' AND status='confirmed' AND ends_at>clock_timestamp()
 AND ticket_hash=$3 AND `+ledgerMatches+` AND NOT EXISTS(SELECT FROM ticket_visits WHERE order_id=o.id)`,
		o.ID, platform.Hash(s.ticketToken(o.ID, o.Generation+1)), platform.Hash(s.ticketToken(o.ID, o.Generation)))
	if err == nil && tag.RowsAffected() != 1 {
		err = unavailableTicket()
	}
	if err == nil {
		_, err = tx.Exec(ctx, `INSERT INTO order_history(order_id,action,details) VALUES($1,'ticket.reissued',jsonb_build_object('version',$2::bigint))`, o.ID, o.Version+1)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	s.finishStaffBooking(w, r, op, o.ID, 200)
}

func unavailableTicket() error {
	return platform.Conflict("reissue_unavailable", "Перевыпуск доступен владельцу оплаченного веб-заказа до первого прохода и окончания визита")
}

func printCode(code string) string {
	if len(code) != 24 {
		return code
	}
	return code[:6] + "-" + code[6:12] + "-" + code[12:18] + "-" + code[18:]
}
