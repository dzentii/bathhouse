CREATE TABLE order_mail (
 id bigserial PRIMARY KEY,
 order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('ticket','deposit','balance','move','reissue','refund','resend')),
 amount bigint NOT NULL DEFAULT 0,
 actor text,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sent','failed','cancelled')),
 attempts integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 next_try timestamptz NOT NULL DEFAULT clock_timestamp(),
 sent_at timestamptz
);
CREATE INDEX order_mail_due ON order_mail(next_try,id) WHERE state='pending';
CREATE INDEX order_mail_history ON order_mail(order_id,id DESC);

-- The queue stores event data only. Contact details remain subject to order retention.
CREATE OR REPLACE FUNCTION queue_order_mail() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 event_kind text;
 value bigint := 0;
BEGIN
 IF coalesce(NEW.buyer->>'email','')='' OR NEW.status<>'confirmed' THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' OR OLD.status<>'confirmed' THEN
   event_kind := CASE WHEN NEW.deposit_paid_kopecks>0 AND NEW.balance_paid_at IS NULL THEN 'deposit' ELSE 'ticket' END;
 ELSIF NEW.refunded_kopecks>OLD.refunded_kopecks OR NEW.returned_seats<>OLD.returned_seats THEN
   event_kind := 'refund';
   value := NEW.refunded_kopecks-OLD.refunded_kopecks;
 ELSIF NEW.balance_paid_at IS NOT NULL AND OLD.balance_paid_at IS NULL THEN
   event_kind := 'balance';
 ELSIF NEW.selection IS DISTINCT FROM OLD.selection THEN
   event_kind := 'move';
   value := NEW.move_refund_kopecks-OLD.move_refund_kopecks;
 ELSIF NEW.ticket_generation<>OLD.ticket_generation AND NEW.version<>OLD.version THEN
   -- Only a standalone reissue increments version together with generation.
   event_kind := 'reissue';
 ELSE RETURN NEW;
 END IF;
 UPDATE order_mail SET state='cancelled' WHERE order_id=NEW.id AND state='pending' AND kind<>'refund';
 INSERT INTO order_mail(order_id,kind,amount) VALUES(NEW.id,event_kind,value);
 RETURN NEW;
END $$;
CREATE TRIGGER order_mail_event AFTER INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION queue_order_mail();
