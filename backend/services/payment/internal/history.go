package payment

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

func (s *Service) attempts(ctx context.Context, id string, limit, offset int) ([]Attempt, error) {
	rows, err := s.DB.Query(ctx, "SELECT "+columns+" FROM attempts WHERE order_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3", id, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []Attempt{}
	for rows.Next() {
		a, err := scan(rows)
		if err != nil {
			return nil, err
		}
		a.FormURL = ""
		items = append(items, a)
	}
	return items, rows.Err()
}
func (s *Service) listAttempts(w http.ResponseWriter, r *http.Request, admin bool) {
	id := chi.URLParam(r, "orderID")
	provider := ""
	if admin {
		parsed, err := uuid.Parse(id)
		if err != nil {
			platform.Fail(w, platform.Bad("Некорректный заказ"))
			return
		}
		id = parsed.String()
		if err = s.checkOrderBath(r.Context(), id); err != nil {
			platform.Fail(w, err)
			return
		}
	} else {
		order, err := s.order(r)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		id = order.ID
		provider = "mock"
		if account, ok := s.Accounts[order.Bath]; ok {
			provider = account.Mode
		}
	}
	limit, offset, err := platform.Page(r)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	items, err := s.attempts(r.Context(), id, limit, offset)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	response := map[string]any{"items": items, "limit": limit, "offset": offset, "test_mode": true}
	if !admin {
		response["provider"] = provider
	}
	platform.JSON(w, 200, response)
}

func (s *Service) checkOrderBath(ctx context.Context, id string) error {
	actor := platform.CurrentAdmin(ctx)
	if !actor.RestrictedBaths() {
		return nil
	}
	// #nosec G704 -- Validated Booking origin and canonical UUID.
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.Config.BookingURL+"/internal/orders/"+id+"/bath", nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-Internal-Key", s.Config.InternalKey)
	res, err := platform.Client.Do(req)
	if err != nil {
		return platform.Err(503, "booking_unavailable", "Не удалось проверить доступ к заказу")
	}
	defer func() { _ = res.Body.Close() }()
	notFound := platform.Err(404, "not_found", "Заказ не найден")
	if res.StatusCode == http.StatusNotFound {
		return notFound
	}
	var order struct {
		BathID int32 `json:"bath_id"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&order) != nil || order.BathID <= 0 {
		return platform.Err(503, "booking_unavailable", "Не удалось проверить доступ к заказу")
	}
	if !actor.CanAccessBath(order.BathID) {
		return notFound
	}
	return nil
}
func (s *Service) internalHistory(w http.ResponseWriter, r *http.Request) {
	var in struct {
		OrderID  string    `json:"order_id" validate:"required,uuid"`
		Limit    int       `json:"limit" validate:"required,min=1,max=100"`
		Before   time.Time `json:"before" validate:"required"`
		BeforeID string    `json:"before_id" validate:"required,max=128"`
	}
	if err := platform.Decode(w, r, &in); err != nil {
		platform.Fail(w, err)
		return
	}
	rows, err := s.DB.Query(r.Context(), "SELECT "+columns+" FROM attempts WHERE order_id=$1 AND (created_at,('payment:'||id::text) COLLATE \"C\")<($2,$3) ORDER BY created_at DESC,id DESC LIMIT $4", in.OrderID, in.Before, in.BeforeID, in.Limit)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	defer rows.Close()
	items := []Attempt{}
	for rows.Next() {
		a, err := scan(rows)
		if err != nil {
			platform.Fail(w, err)
			return
		}
		a.FormURL = ""
		items = append(items, a)
	}
	if err = rows.Err(); err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"items": items})
}
