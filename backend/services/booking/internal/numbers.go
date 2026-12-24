package booking

import (
	"context"
	"regexp"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var orderNumber = regexp.MustCompile(`^[1-9][0-9]{7,17}$`)

// Internal actions use the primary key. A printed number is only a locator:
// callers still enforce the same ownership, capability and bath checks.
func (s *Service) resolveOrder(ctx context.Context, id string) (string, error) {
	if !orderNumber.MatchString(id) {
		if uuid.Validate(id) != nil {
			return "", missingOrder
		}
		return id, nil
	}
	var key string
	err := s.DB.QueryRow(ctx, "SELECT id::text FROM orders WHERE order_number=$1::text::bigint", id).Scan(&key)
	if err == pgx.ErrNoRows {
		return "", missingOrder
	}
	return key, err
}
