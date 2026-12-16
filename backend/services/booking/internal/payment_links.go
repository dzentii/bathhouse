package booking

import (
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// A payment invitation starts a new web checkout. Existing unpaid staff
// bookings keep their original terms. No order token exists until claim.
func (s *Service) insertPaymentLink(w http.ResponseWriter, r *http.Request, op *platform.Operation, id, key, fingerprint string, sel Selection, buyer Buyer, q Quote, d Department) {
	ctx := r.Context()
	actor := platform.CurrentAdmin(ctx)
	tx := op.Tx
	secret := platform.RandomToken()
	var expires time.Time
	err := tx.QueryRow(ctx, `INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,request_hash,selection,buyer,quote,
 amount_kopecks,starts_at,ends_at,held_at,pay_until,expires_at)
 SELECT $1,$2,'held','',$3,$4,$5,$6,$7,$8,$9,$10,t,least($9::timestamptz,t+$11::int*interval '1 minute'),least($9::timestamptz,t+($11::int+1)*interval '1 minute')
 FROM (SELECT clock_timestamp() t) timing WHERE t<$9::timestamptz RETURNING pay_until`,
		id, d.ID, key, fingerprint, bytesJSON(sel), bytesJSON(buyer), bytesJSON(q), q.Amount, sel.StartsAt, sel.EndsAt, d.WebHoldMinutes).Scan(&expires)
	if err == pgx.ErrNoRows {
		err = platform.Conflict("order_inactive", "Сеанс уже начался")
	}
	if err == nil {
		err = allocateOrder(ctx, tx, d, id, sel)
	}
	if err == nil {
		_, err = tx.Exec(ctx, "INSERT INTO payment_links(order_id,created_by,secret_hash) VALUES($1,$2,$3)", id, actor.ID, platform.Hash(secret))
	}
	if err == nil {
		err = emitOrder(ctx, tx, "order.held", id, map[string]any{"order_id": id, "expires_at": expires})
	}
	if err == nil {
		err = linkAction(tx, r, id, "order.link_created")
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.BindOrder(id, expires)
	op.Commit(w, r, 201, map[string]any{"order_id": id, "expires_at": expires, "amount_kopecks": q.Amount, "payment_path": "/payment/" + id + "#claim=" + secret, "test_mode": true})
}
func linkAction(tx pgx.Tx, r *http.Request, id, action string) error {
	ctx := r.Context()
	actor := platform.CurrentAdmin(ctx)
	if _, err := tx.Exec(ctx, "INSERT INTO order_history(order_id,actor_id,action,actor_name) VALUES($1,$2,$3,$4)", id, actor.ID, action, actor.DisplayName); err != nil {
		return err
	}
	return audit(ctx, tx, actor, action, id, nil, nil)
}

func (s *Service) claimPaymentLink(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Secret string `json:"secret" validate:"required,len=64,hexadecimal"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	id, err := uuid.Parse(chi.URLParam(r, "orderID"))
	missing := platform.Err(404, "not_found", "Ссылка недоступна или срок истёк")
	if err != nil {
		platform.Fail(w, missing)
		return
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// Only the original secret and request key can recover a lost response.
	op, err := platform.LoadOperation(r, tx, "claim:"+id.String()+":"+platform.Hash(in.Secret), s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	token := platform.RandomToken()
	var expires time.Time
	// Evaluate the deadline after waiting for any concurrent order operation.
	err = tx.QueryRow(ctx, `WITH candidate AS MATERIALIZED (
 SELECT o.id,o.pay_until,o.expires_at FROM orders o JOIN payment_links l ON l.order_id=o.id
 WHERE o.id=$1 AND l.secret_hash=$2 AND o.status='held' AND o.access_hash=''
 FOR UPDATE OF o
 )
 UPDATE orders o SET access_hash=$3,version=version+1 FROM candidate c
 WHERE o.id=c.id AND least(c.pay_until,c.expires_at)>clock_timestamp()
 RETURNING o.expires_at`, id, platform.Hash(in.Secret), platform.Hash(token)).Scan(&expires)
	if err == pgx.ErrNoRows {
		err = missing
	}
	if err == nil {
		_, err = tx.Exec(ctx, "UPDATE payment_links SET secret_hash=NULL,claimed_at=clock_timestamp() WHERE order_id=$1", id)
	}
	if err == nil {
		_, err = tx.Exec(ctx, "INSERT INTO order_history(order_id,action) VALUES($1,'order.link_claimed')", id)
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	o, err := getOrder(ctx, tx, id.String(), false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.BindOrder(id.String(), expires)
	op.Commit(w, r, 200, map[string]any{"order": o, "order_token": token})
}

func (s *Service) revokePaymentLink(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Version int64 `json:"version" validate:"min=1"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	ctx := r.Context()
	tx, _, o, err := s.lockedOrder(ctx, chi.URLParam(r, "orderID"), "", true)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	op, err := platform.LoadOperation(r, tx, "revoke-link:"+platform.CurrentAdmin(ctx).ID, s.Config.InternalKey)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if op.Replay(w, r) {
		return
	}
	if o.Status != "held" || o.Version != in.Version {
		platform.Fail(w, platform.Conflict("version_conflict", "Обновите заказ перед отзывом ссылки"))
		return
	}
	tag, err := tx.Exec(ctx, "UPDATE payment_links SET revoked_at=clock_timestamp(),secret_hash=NULL WHERE order_id=$1 AND secret_hash IS NOT NULL", o.ID)
	if err == nil && tag.RowsAffected() == 0 {
		err = platform.Conflict("link_unavailable", "Заказ не имеет неиспользованной ссылки")
	}
	if err == nil {
		_, err = tx.Exec(ctx, "UPDATE orders SET status='released',version=version+1 WHERE id=$1", o.ID)
	}
	if err == nil {
		_, err = tx.Exec(ctx, "UPDATE allocations SET active=false WHERE order_id=$1", o.ID)
	}
	if err == nil {
		err = emitOrder(ctx, tx, "order.released", o.ID, map[string]string{"order_id": o.ID})
	}
	if err == nil {
		err = linkAction(tx, r, o.ID, "order.link_revoked")
	}
	if err != nil {
		platform.Fail(w, err)
		return
	}
	op.Commit(w, r, 200, map[string]string{"order_id": o.ID, "status": "released"})
}
