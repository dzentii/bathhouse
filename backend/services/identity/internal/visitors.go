package identity

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/redis/go-redis/v9"
	"golang.org/x/crypto/bcrypt"
)

type visitorInput struct {
	Phone     string `json:"phone"`
	Purpose   string `json:"purpose"`
	Order     string `json:"order_id"`
	Challenge string `json:"challenge_id"`
	Code      string `json:"code"`
	Proof     string `json:"proof"`
	Old       string `json:"old_proof"`
	Password  string `json:"password"`
	Visitor   string `json:"visitor_id"`
	Reason    string `json:"reason"`
	Name      string `json:"name"`
	Session   string `json:"session_id"`
}

func canonicalVisitorPhone(raw string) string {
	phone := strings.NewReplacer(" ", "", "-", "", "(", "", ")", "").Replace(strings.TrimSpace(raw))
	if len(phone) == 11 && (phone[0] == '8' || phone[0] == '7') {
		phone = "+7" + phone[1:]
	}
	return phone
}

var profileNumber = regexp.MustCompile(`^[1-9][0-9]{5,17}$`)
var orderNumber = regexp.MustCompile(`^[1-9][0-9]{7,17}$`)
var phoneFormat = regexp.MustCompile(`^\+[1-9][0-9]{9,14}$`)
var visitorDenied = platform.Err(401, "visitor_denied", "Подтверждение или данные входа недействительны")
var visitorPasswordLimit = redis.NewScript(`local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],900) end; return n`)

var tooMany = platform.Err(429, "rate_limited", "Превышен лимит попыток")

func (s *Service) visitorRoutes(r chi.Router) {
	r.Get("/api/v1/visitor/me", s.visitorRead)
	r.With(platform.Internal(s.Config.InternalKey)).Get("/internal/visitor", s.visitorRead)
	for _, p := range []string{"codes", "verify", "register", "login", "reset", "phone", "profile", "close", "revoke", "restore"} {
		r.With(platform.RequireIdempotency(s.Config.InternalKey)).Post("/api/v1/visitor/"+p, s.visitorWrite)
	}
}

type visitorDB interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func visitorSession(r *http.Request, db visitorDB, lock bool) (string, error) {
	token := platform.Bearer(r)
	if !strings.HasPrefix(token, "v1.") || len(token) != 67 {
		return "", visitorDenied
	}
	q := `SELECT v.id::text FROM visitors v JOIN visitor_sessions s ON v.id=s.visitor_id WHERE s.digest=$1 AND s.expires_at>clock_timestamp() AND v.closed_at IS NULL`
	if lock {
		// Check the deadline after both locks are acquired, even when the
		// preceding transaction only held locks and left the rows unchanged.
		q = `WITH locked AS MATERIALIZED (
 SELECT v.id,s.expires_at FROM visitors v JOIN visitor_sessions s ON v.id=s.visitor_id
 WHERE s.digest=$1 AND v.closed_at IS NULL FOR UPDATE OF v,s
) SELECT id::text FROM locked WHERE expires_at>clock_timestamp()`
	}
	var id string
	e := db.QueryRow(r.Context(), q, platform.Hash(token)).Scan(&id)
	if errors.Is(e, pgx.ErrNoRows) {
		e = visitorDenied
	}
	return id, e
}

func (s *Service) visitorRead(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	id, e := visitorSession(r, s.DB, false)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	ctx := r.Context()
	if r.URL.Path == "/internal/visitor" {
		var phone string
		if proof := r.Header.Get("X-Contact-Proof"); proof != "" {
			e = s.DB.QueryRow(ctx, `SELECT phone FROM visitor_codes WHERE proof=$1 AND purpose='claim' AND binding=$2 AND verified_at>now()-interval '3 minutes' AND NOT used`, platform.Hash(proof), id+":"+r.Header.Get("X-Claim-Order")).Scan(&phone)
			if e != nil {
				if errors.Is(e, pgx.ErrNoRows) {
					e = visitorDenied
				}
				platform.Fail(w, e)
				return
			}
		}
		platform.JSON(w, 200, map[string]string{"id": id, "contact": phone})
		return
	}
	var result map[string]any
	e = s.DB.QueryRow(ctx, `SELECT jsonb_build_object('id',id,'profile_number',profile_number::text,'name',name,'phone',phone,'verified_at',verified_at,'sessions',
 (SELECT jsonb_agg(jsonb_build_object('id',id,'current',digest=$2,'expires_at',expires_at) ORDER BY created_at DESC)
 FROM visitor_sessions WHERE visitor_id=v.id AND expires_at>now())) FROM visitors v WHERE id=$1 AND closed_at IS NULL`, id, platform.Hash(platform.Bearer(r))).Scan(&result)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	platform.JSON(w, 200, result)
}

func (s *Service) visitorWrite(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var in visitorInput
	if e := platform.Decode(w, r, &in); e != nil {
		platform.Fail(w, e)
		return
	}
	in.Phone = canonicalVisitorPhone(in.Phone)
	ctx := r.Context()
	action := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
	if action != "visitor-recovery" {
		const windowSeconds = 60
		n, e := rateScript.Run(ctx, s.Redis, []string{"visitor:ip:" + action + ":" + platform.Hash(platform.ClientAddress(r))}, windowSeconds).Int()
		if e != nil {
			platform.Fail(w, platform.Err(503, "rate_limit_unavailable", "Временно недоступно"))
			return
		}
		if n > 40 {
			// Only the shared IP budget has this fixed window. Phone and
			// password limits have separate cooldowns.
			w.Header().Set("Retry-After", strconv.Itoa(windowSeconds))
			platform.Fail(w, tooMany)
			return
		}
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	defer tx.Rollback(ctx)
	actor := platform.CurrentAdmin(ctx).ID
	op, e := platform.LoadOperation(r, tx, "visitor:"+action+":"+actor+platform.Hash(platform.Bearer(r)), s.Config.InternalKey)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	if action == "visitor-recovery" {
		if e = ownerTransaction(ctx, tx, platform.CurrentAdmin(ctx)); e != nil {
			platform.Fail(w, e)
			return
		}
	}
	op.TTL = 3 * time.Minute
	if prior := op.ReplayBody(); prior != nil {
		var saved struct {
			Token string `json:"token"`
		}
		if err := json.Unmarshal(prior, &saved); err != nil {
			platform.Fail(w, err)
			return
		}
		if saved.Token != "" {
			var live bool
			if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM visitor_sessions WHERE digest=$1 AND expires_at>clock_timestamp())", platform.Hash(saved.Token)).Scan(&live); err != nil {
				platform.Fail(w, err)
				return
			}
			if !live {
				platform.Fail(w, visitorDenied)
				return
			}
		}
	}
	if op.Replay(w, r) {
		return
	}
	var out any
	switch action {
	case "codes":
		out, e = s.sendCode(r, tx, in)
	case "verify":
		out, e = s.verifyCode(r, tx, in)
	default:
		out, e = s.changeVisitor(r, tx, action, in)
	}
	if e != nil {
		var pg *pgconn.PgError
		if errors.As(e, &pg) && pg.Code == "23505" {
			e = platform.Conflict("contact_unavailable", "Контакт недоступен")
		}
		if errors.Is(e, pgx.ErrNoRows) {
			e = visitorDenied
		}
		platform.Fail(w, e)
		return
	}
	op.Commit(w, r, 200, out)
}

func (s *Service) sendCode(r *http.Request, tx pgx.Tx, in visitorInput) (any, error) {
	if s.inbox() == "" {
		return nil, platform.Err(503, "delivery_disabled", "Тестовая доставка отключена")
	}
	if !phoneFormat.MatchString(in.Phone) {
		return nil, platform.Bad("Укажите телефон в международном формате")
	}
	binding := ""
	switch in.Purpose {
	case "login", "register", "reset", "restore":
	case "old", "new", "close", "claim":
		id, e := visitorSession(r, tx, true)
		if e != nil {
			return nil, e
		}
		binding = id
		if in.Purpose == "claim" {
			if !orderNumber.MatchString(in.Order) {
				return nil, platform.Bad("Укажите заказ")
			}
			binding += ":" + in.Order
		}
	default:
		return nil, platform.Bad("Неизвестная цель")
	}
	ctx := r.Context()
	if _, e := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,1))", in.Phone); e != nil {
		return nil, e
	}
	var limited bool
	e := tx.QueryRow(ctx, `SELECT count(*) FILTER(WHERE created_at>now()-interval '15 minutes')>=5 OR
 count(*) FILTER(WHERE created_at>now()-interval '60 seconds' OR blocked_until>now())>0 FROM visitor_codes WHERE phone=$1`, in.Phone).Scan(&limited)
	if e != nil {
		return nil, e
	}
	if limited {
		return nil, tooMany
	}
	if _, e = tx.Exec(ctx, "UPDATE visitor_codes SET used=true WHERE phone=$1 AND NOT used", in.Phone); e != nil {
		return nil, e
	}
	n, e := rand.Int(rand.Reader, big.NewInt(1000000))
	if e != nil {
		return nil, e
	}
	code := fmt.Sprintf("%06d", n)
	id := uuid.NewString()
	payload, e := platform.SealNotification(s.Config.InternalKey, []byte(code))
	if e != nil {
		return nil, e
	}
	_, e = tx.Exec(ctx, `WITH c AS (INSERT INTO visitor_codes(id,phone,purpose,binding,digest) VALUES($1,$2,$3,$4,$5) RETURNING id)
 INSERT INTO visitor_notifications(id,payload) SELECT id,$6 FROM c`, id, in.Phone, in.Purpose, binding, platform.KeyedHash(s.Config.InternalKey, id+code), payload)
	return map[string]string{"challenge_id": id}, e
}

func (s *Service) verifyCode(r *http.Request, tx pgx.Tx, in visitorInput) (any, error) {
	if uuid.Validate(in.Challenge) != nil || len(in.Code) != 6 {
		return nil, visitorDenied
	}
	ctx := r.Context()
	// Serialize verification and resend for the same phone so that a fifth
	// failed attempt cannot race a fresh challenge past the block.
	if _, e := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended(phone,1)) FROM visitor_codes WHERE id=$1", in.Challenge); e != nil {
		return nil, e
	}
	var digest string
	e := tx.QueryRow(ctx, `SELECT digest FROM visitor_codes WHERE id=$1 AND NOT used AND verified_at IS NULL AND failures<5 AND created_at>clock_timestamp()-interval '3 minutes' FOR UPDATE`, in.Challenge).Scan(&digest)
	if e != nil {
		return nil, e
	}
	if !platform.Equal(digest, platform.KeyedHash(s.Config.InternalKey, in.Challenge+in.Code)) {
		_, e = tx.Exec(ctx, `UPDATE visitor_codes SET failures=failures+1,blocked_until=CASE WHEN failures=4 THEN now()+interval '15 minutes' END WHERE id=$1`, in.Challenge)
		if e != nil {
			return nil, e
		}
		if e = tx.Commit(ctx); e != nil {
			return nil, e
		}
		return nil, visitorDenied
	}
	proof := platform.RandomToken()
	_, e = tx.Exec(ctx, "UPDATE visitor_codes SET verified_at=now(),proof=$2 WHERE id=$1", in.Challenge, platform.Hash(proof))
	return map[string]string{"proof": proof}, e
}

func consume(ctx context.Context, tx pgx.Tx, proof, purpose, binding string) (string, error) {
	var phone string
	e := tx.QueryRow(ctx, `UPDATE visitor_codes SET used=true WHERE proof=$1 AND purpose=$2 AND binding=$3 AND NOT used
 AND verified_at>clock_timestamp()-interval '3 minutes' RETURNING phone`, platform.Hash(proof), purpose, binding).Scan(&phone)
	return phone, e
}

func (s *Service) changeVisitor(r *http.Request, tx pgx.Tx, action string, in visitorInput) (any, error) {
	ctx := r.Context()
	ok := map[string]bool{"ok": true}
	var id, phone, password string
	var e error
	switch action {
	case "visitor-recovery":
		if in.Purpose != "" || !phoneFormat.MatchString(in.Phone) || !profileNumber.MatchString(in.Visitor) || len(strings.TrimSpace(in.Reason)) < 10 || len(in.Reason) > 500 {
			return nil, platform.Bad("Проверьте данные восстановления")
		}
		a := platform.CurrentAdmin(ctx)
		e = tx.QueryRow(ctx, "SELECT id::text FROM visitors WHERE profile_number=$1::text::bigint AND closed_at IS NULL AND phone<>$2 FOR UPDATE", in.Visitor, in.Phone).Scan(&id)
		if e != nil {
			return nil, e
		}
		if _, e = tx.Exec(ctx, "UPDATE visitor_recovery_audit SET used_at=now() WHERE visitor_id=$1 AND used_at IS NULL", id); e != nil {
			return nil, e
		}
		_, e = tx.Exec(ctx, `INSERT INTO visitor_recovery_audit(id,visitor_id,actor_id,reason,target_digest) VALUES($1,$2,$3,$4,$5)`, uuid.NewString(), id, a.ID, in.Reason, platform.KeyedHash(s.Config.InternalKey, in.Phone))
		return ok, e
	case "register", "login", "reset", "restore":
		if !validPassword(in.Password) {
			return nil, platform.Bad("Проверьте длину пароля")
		}
		if action == "login" && in.Phone != "" {
			if !phoneFormat.MatchString(in.Phone) || in.Proof != "" {
				return nil, visitorDenied
			}
			phone = in.Phone
		} else {
			phone, e = consume(ctx, tx, in.Proof, action, "")
			if e != nil {
				return nil, e
			}
		}
		if action == "login" {
			// Limit attempts across IPs, including for non-existent accounts.
			k := "visitor:password:" + platform.KeyedHash(s.Config.InternalKey, phone)
			n, err := visitorPasswordLimit.Run(ctx, s.Redis, []string{k}).Int()
			if err != nil {
				return nil, platform.Err(503, "rate_limit_unavailable", "Вход временно недоступен")
			}
			if n > 5 {
				return nil, tooMany
			}
		}
		if action == "restore" {
			if !profileNumber.MatchString(in.Visitor) {
				return nil, visitorDenied
			}
			e = tx.QueryRow(ctx, "SELECT id::text,password_hash FROM visitors WHERE profile_number=$1::text::bigint AND closed_at IS NULL FOR UPDATE", in.Visitor).Scan(&id, &password)
		} else if action != "register" {
			e = tx.QueryRow(ctx, "SELECT id::text,password_hash FROM visitors WHERE phone=$1 AND closed_at IS NULL FOR UPDATE", phone).Scan(&id, &password)
		}
		if e != nil && !errors.Is(e, pgx.ErrNoRows) {
			return nil, e
		}
		if action == "login" && errors.Is(e, pgx.ErrNoRows) {
			_, _ = bcrypt.GenerateFromPassword([]byte(in.Password), 12)
		}
		if e != nil || (action == "login" || action == "restore") && bcrypt.CompareHashAndPassword([]byte(password), []byte(in.Password)) != nil {
			if e = tx.Commit(ctx); e != nil {
				return nil, e
			}
			return nil, visitorDenied
		}
	default:
		id, e = visitorSession(r, tx, true)
		if e != nil {
			return nil, e
		}
		switch action {
		case "profile":
			name := strings.TrimSpace(in.Name)
			if name == "" || len([]rune(name)) > 100 {
				return nil, platform.Bad("Проверьте имя")
			}
			_, e = tx.Exec(ctx, "UPDATE visitors SET name=$2 WHERE id=$1", id, name)
			return ok, e
		case "revoke":
			if in.Session != "" && uuid.Validate(in.Session) != nil {
				return nil, platform.Bad("Некорректный сеанс")
			}
			_, e = tx.Exec(ctx, "DELETE FROM visitor_sessions WHERE visitor_id=$1 AND ($2='' OR id::text=$2)", id, in.Session)
			return ok, e
		case "phone", "close":
			kind := "old"
			proof := in.Old
			if action == "close" {
				kind = "close"
				proof = in.Proof
			}
			old, err := consume(ctx, tx, proof, kind, id)
			if err != nil {
				return nil, err
			}
			if e = tx.QueryRow(ctx, "SELECT password_hash FROM visitors WHERE id=$1 AND phone=$2", id, old).Scan(&password); e != nil {
				return nil, e
			}
			if bcrypt.CompareHashAndPassword([]byte(password), []byte(in.Password)) != nil {
				if e = tx.Commit(ctx); e != nil {
					return nil, e
				}
				return nil, visitorDenied
			}
			if action == "phone" {
				phone, e = consume(ctx, tx, in.Proof, "new", id)
				if e != nil {
					return nil, e
				}
				if phone == old {
					return nil, platform.Bad("Нужен новый номер")
				}
			}
		default:
			return nil, visitorDenied
		}
	}
	result := map[string]string{}
	if action == "register" || action == "reset" {
		h, err := bcrypt.GenerateFromPassword([]byte(in.Password), 12)
		if err != nil {
			return nil, err
		}

		if action == "register" {
			id = uuid.NewString()
			_, e = tx.Exec(ctx, "INSERT INTO visitors(id,phone,password_hash) VALUES($1,$2,$3)", id, phone, string(h))
		} else {
			_, e = tx.Exec(ctx, "UPDATE visitors SET password_hash=$2,recovery_hash=NULL WHERE id=$1", id, string(h))
		}
		if e != nil {
			return nil, e
		}
	}
	if action == "restore" {
		var approval string
		e = tx.QueryRow(ctx, `UPDATE visitor_recovery_audit SET used_at=now() WHERE visitor_id=$1 AND used_at IS NULL AND target_digest=$2 AND created_at>clock_timestamp()-interval '10 minutes' RETURNING id::text`, id, platform.KeyedHash(s.Config.InternalKey, phone)).Scan(&approval)
		if e != nil {
			return nil, e
		}
	}
	if action != "login" && action != "register" {
		if _, e = tx.Exec(ctx, "UPDATE visitor_codes SET used=true WHERE NOT used AND split_part(binding,':',1)=$1", id); e != nil {
			return nil, e
		}
		if _, e = tx.Exec(ctx, "DELETE FROM visitor_sessions WHERE visitor_id=$1", id); e != nil {
			return nil, e
		}
		if _, e = tx.Exec(ctx, "UPDATE visitor_recovery_audit SET used_at=now() WHERE visitor_id=$1 AND used_at IS NULL", id); e != nil {
			return nil, e
		}
	}
	if action == "close" {
		_, e = tx.Exec(ctx, "UPDATE visitors SET closed_at=now(),phone=NULL,name='',password_hash=NULL,recovery_hash=NULL WHERE id=$1", id)
		return ok, e
	}
	if action == "phone" || action == "restore" {
		if _, e = tx.Exec(ctx, "UPDATE visitors SET phone=$2,verified_at=now() WHERE id=$1", id, phone); e != nil {
			return nil, e
		}
	}
	if action == "login" || action == "reset" {
		s.Redis.Del(ctx, "visitor:password:"+platform.KeyedHash(s.Config.InternalKey, phone))
	}
	result["token"] = "v1." + platform.RandomToken()
	result["id"] = id
	_, e = tx.Exec(ctx, "INSERT INTO visitor_sessions(id,visitor_id,digest) VALUES($1,$2,$3)", uuid.NewString(), id, platform.Hash(result["token"]))
	return result, e
}
