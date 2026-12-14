package identity

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"slices"

	"banya.local/backend/internal/platform"
)

func (s *Service) employeeBaths(ctx context.Context, raw json.RawMessage, role string) ([]int32, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var ids []int32
	if err := json.Unmarshal(raw, &ids); err != nil || len(ids) > 100 {
		return nil, platform.Bad("bath_ids должен быть null или списком до 100 идентификаторов бань")
	}
	if role == "owner" && ids != nil {
		return nil, platform.Bad("Владелец имеет доступ ко всем баням")
	}
	slices.Sort(ids)
	for i, id := range ids {
		if id <= 0 || (i > 0 && ids[i-1] == id) {
			return nil, platform.Bad("Идентификаторы бань должны быть положительными и уникальными")
		}
	}
	if len(ids) == 0 {
		return ids, nil
	}
	body, err := json.Marshal(map[string][]int32{"bath_ids": ids})
	if err != nil {
		return nil, err
	}
	// #nosec G704 -- Catalog origin is trusted startup configuration; request path is fixed.
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.Config.CatalogURL+"/internal/baths/validate-assignments", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Internal-Key", s.Config.InternalKey)
	res, err := platform.Client.Do(req)
	if err != nil {
		return nil, platform.Err(503, "catalog_unavailable", "Не удалось проверить список бань")
	}
	defer func() { _ = res.Body.Close() }()
	switch res.StatusCode {
	case http.StatusNoContent:
		return ids, nil
	case http.StatusNotFound:
		return nil, platform.Bad("В списке есть несуществующая баня")
	default:
		return nil, platform.Err(503, "catalog_unavailable", "Не удалось проверить список бань")
	}
}
