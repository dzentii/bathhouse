package booking

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
)

func (s *Service) orderHistory(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "orderID")
	order, err := getOrder(r.Context(), s.DB, id, false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	window, err := platform.HistoryQuery(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	rows, err := s.DB.Query(r.Context(), `SELECT id,action,details,actor_id,actor_name,created_at FROM (
 SELECT CASE WHEN source_event_id IS NULL THEN 'booking:'||id::text ELSE 'event:'||source_event_id::text END AS id,action,CASE WHEN action='order.note' THEN
 (CASE WHEN EXISTS(SELECT 1 FROM orders WHERE id=$1 AND contact_purge_at>clock_timestamp() AND contacts_purged_at IS NULL) THEN details ELSE details-'text' END)||jsonb_build_object('note_id',id)
 ELSE details END AS details,COALESCE(actor_id::text,'') AS actor_id,actor_name,created_at FROM order_history WHERE order_id=$1
 ) history WHERE (created_at,id COLLATE "C")<($2,$3) ORDER BY created_at DESC,id COLLATE "C" DESC LIMIT $4`, id, window.Before, window.BeforeID, window.Limit)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	items := []platform.HistoryEntry{}
	for rows.Next() {
		var e platform.HistoryEntry
		e.Source = "booking"
		e.EntityID = id
		if err = rows.Scan(&e.ID, &e.Action, &e.Details, &e.ActorID, &e.ActorName, &e.CreatedAt); err != nil {
			rows.Close()
			platform.Fail(w, err)
			return
		}
		items = append(items, e)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if order.StaffActorID != nil {
		platform.HistoryResponse(w, items, window.Limit)
		return
	}
	var attempts struct {
		Items []PaymentAttempt `json:"items"`
	}
	input := map[string]any{"order_id": id, "limit": window.Limit, "before": window.Before, "before_id": window.BeforeID}
	ctx, cancel := context.WithTimeout(r.Context(), 1500*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.Config.PaymentURL+"/internal/payment-history", bytes.NewReader(bytesJSON(input)))
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if err = internalResponse(ctx, req, s.Config.InternalKey, &attempts); err != nil || attempts.Items == nil {
		if err = r.Context().Err(); err != nil {
			platform.Fail(w, err)
			return
		}
		// A combined cursor from an incomplete timeline could permanently skip
		// payment entries. Clients retry the same page after recovery.
		platform.JSON(w, http.StatusOK, map[string]any{"items": items, "payment_history_unavailable": true})
		return
	}
	for _, a := range attempts.Items {
		items = append(items, platform.HistoryEntry{ID: "payment:" + a.ID, Source: "payment", Action: "payment.created", EntityID: id, CreatedAt: a.CreatedAt, Details: bytesJSON(map[string]any{"payment_id": a.ID, "part": a.Part, "amount_kopecks": a.Amount, "currency": a.Currency, "outcome": a.Outcome})})
	}
	platform.HistoryResponse(w, items, window.Limit)
}
func (s *Service) departmentHistory(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "departmentID")
	if len(id) < 1 || len(id) > 80 {
		platform.Fail(w, platform.Bad("Некорректное отделение"))
		return
	}
	window, err := platform.HistoryQuery(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	if scope := r.URL.Query().Get("scope"); scope != "" {
		if scope != "cashier" {
			platform.Fail(w, platform.Bad("Неизвестный раздел журнала"))
			return
		}
		s.cashierHistory(w, r, id, window)
		return
	}
	query := url.Values{"limit": {strconv.Itoa(window.Limit)}, "before": {window.Before.Format(time.RFC3339Nano)}, "before_id": {window.BeforeID}}
	// #nosec G704 -- Fixed configured service origin; the department ID is escaped as one path segment and query values are encoded.
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, s.Config.CatalogURL+"/internal/departments/"+url.PathEscape(id)+"/history?"+query.Encode(), nil)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	var response struct {
		Items []platform.HistoryEntry `json:"items"`
	}
	if err = internalResponse(r.Context(), req, s.Config.InternalKey, &response); err != nil {
		platform.Fail(w, err)
		return
	}
	items := response.Items
	rows, err := s.DB.Query(r.Context(), `SELECT id,action,entity_id,admin_id,actor_name,before_value,after_value,created_at FROM (
 SELECT 'booking-audit:'||id::text AS id,action,entity_id,admin_id::text,actor_name,before_value,after_value,created_at FROM audit
 WHERE entity_id=$1 OR entity_id IN(SELECT id::text FROM resource_blocks WHERE department_id=$1)
 ) history WHERE (created_at,id COLLATE "C")<($2,$3) ORDER BY created_at DESC,id COLLATE "C" DESC LIMIT $4`, id, window.Before, window.BeforeID, window.Limit)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var e platform.HistoryEntry
		e.Source = "booking"
		if err = rows.Scan(&e.ID, &e.Action, &e.EntityID, &e.ActorID, &e.ActorName, &e.Before, &e.After, &e.CreatedAt); err != nil {
			platform.Fail(w, err)
			return
		}
		items = append(items, e)
	}
	if err = rows.Err(); err != nil {
		platform.Fail(w, err)
		return
	}
	platform.HistoryResponse(w, items, window.Limit)
}
func internalResponse(ctx context.Context, req *http.Request, key string, target any) error {
	req.Header.Set("X-Internal-Key", key)
	req.Header.Set("Content-Type", "application/json")
	// #nosec G704 -- Callers use validated configured service origins and escaped path segments; Client forbids redirects.
	res, err := platform.Client.Do(req)
	if err != nil {
		return platform.Err(503, "service_unavailable", "Сервис истории временно недоступен")
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode == 404 {
		return platform.Err(404, "not_found", "Объект не найден")
	}
	if res.StatusCode != 200 {
		return platform.Err(503, "service_unavailable", "Не удалось получить полную историю")
	}
	if err = json.NewDecoder(io.LimitReader(res.Body, 16<<20)).Decode(target); err != nil {
		return platform.Err(503, "service_unavailable", "Не удалось прочитать полную историю")
	}
	return ctx.Err()
}

// Department access is checked by the route middleware. Never include buyer data,
// free-form notes or payment details from the order history.
func (s *Service) cashierHistory(w http.ResponseWriter, r *http.Request, id string, window platform.HistoryWindow) {
	actor := r.URL.Query().Get("actor_id")
	if actor != "" && !platform.SafeText(actor, 1, 80, false) {
		platform.Fail(w, platform.Bad("Некорректный код сотрудника"))
		return
	}
	rows, err := s.DB.Query(r.Context(), `SELECT 'cashier:'||h.id::text,h.action,h.order_id::text,h.actor_id::text,h.actor_name,h.created_at
 FROM order_history h JOIN orders o ON o.id=h.order_id
 WHERE o.department_id=$1 AND h.action IN ('order.cashier_held','order.cashier_released','order.cashier_confirmed')
 AND ($5='' OR h.actor_id::text=$5)
 AND (h.created_at,('cashier:'||h.id::text) COLLATE "C")<($2,$3)
 ORDER BY h.created_at DESC,('cashier:'||h.id::text) COLLATE "C" DESC LIMIT $4`, id, window.Before, window.BeforeID, window.Limit, actor)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer rows.Close()
	items := []platform.HistoryEntry{}
	for rows.Next() {
		e := platform.HistoryEntry{Source: "booking"}
		if err = rows.Scan(&e.ID, &e.Action, &e.EntityID, &e.ActorID, &e.ActorName, &e.CreatedAt); err != nil {
			platform.Fail(w, err)
			return
		}
		items = append(items, e)
	}
	if err = rows.Err(); err != nil {
		platform.Fail(w, err)
		return
	}
	platform.HistoryResponse(w, items, window.Limit)
}
