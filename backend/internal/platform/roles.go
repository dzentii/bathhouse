package platform

import (
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
)

func ValidStaffRole(role string) bool {
	switch role {
	case "owner", "admin", "manager", "cashier", "accountant", "controller":
		return true
	}
	return false
}

// Match registered routes, never a user-controlled suffix or a resource ID.
// Identity protects employee management separately with OwnerOnly.
func canUseOperation(role, method, pattern string) bool {
	if role == "owner" || role == "admin" {
		return true
	}
	if !ValidStaffRole(role) {
		return false
	}
	path, ok := strings.CutPrefix(pattern, "/api/v1/admin/")
	if !ok {
		return false
	}
	if role == "controller" {
		switch method + " " + path {
		case "GET baths", "GET baths/{bathID}", "GET baths/{bathID}/departments", "GET departments/{departmentID}", "POST tickets/verify", "POST tickets/visit", "GET visits":
			return true
		}
		return false
	}
	switch method + " " + path {
	case "GET baths", "GET baths/{bathID}", "GET baths/{bathID}/departments", "GET departments/{departmentID}":
		return true
	case "GET reports/sales", "GET reports/daily", "GET reports/period", "GET reports/orders", "GET reports/snapshots", "GET reports/snapshots/{snapshotID}", "POST reports/snapshots":
		return role == "accountant"
	case "GET cashier/shifts/{shiftID}/sales", "GET cashier/shifts", "GET cashier/shifts/{shiftID}":
		return role == "accountant" || role == "cashier"
	case "GET walkins/{infoID}", "GET visits":
		return role == "manager" || role == "cashier"
	case "PUT walkins/{infoID}":
		return role == "manager"
	case "GET orders/{orderID}/checkout", "POST orders/{orderID}/checkout", "POST orders/{orderID}/overtime", "POST cashier/shifts", "POST cashier/shifts/{shiftID}/close", "POST tickets/visit", "POST walkins/{infoID}/sales", "POST tickets/verify", "POST cashier/holds", "GET cashier/holds", "GET cashier/holds/{orderID}", "POST cashier/holds/{orderID}/release", "POST cashier/holds/{orderID}/confirm":
		return role == "cashier"
	case "GET departments/{departmentID}/occupancy", "GET schedules/{departmentID}":
		return role == "cashier" || role == "manager"
	case "PATCH baths/{bathID}", "POST baths/{bathID}/departments", "PATCH departments/{departmentID}", "POST departments/{departmentID}/sync-retry",
		"GET departments/{departmentID}/info", "PUT departments/{departmentID}/info",
		"PUT schedules/{departmentID}", "GET tariffs/{departmentID}", "PUT tariffs/{departmentID}",
		"POST resource-blocks/preview", "GET resource-blocks", "POST resource-blocks", "POST resource-blocks/release", "DELETE resource-blocks/{blockID}", "POST resource-blocks/{blockID}/release", "PATCH resource-blocks/{blockID}",
		"GET departments/{departmentID}/history", "GET departments/{departmentID}/booking-policy", "PATCH departments/{departmentID}/booking-policy",
		"GET departments/{departmentID}/readiness", "GET departments/{departmentID}/layout/versions", "GET departments/{departmentID}/layout/versions/{layoutVersion}", "GET departments/{departmentID}/layout", "PATCH departments/{departmentID}/layout/draft", "POST departments/{departmentID}/layout/publish", "POST departments/{departmentID}/layout/discard",
		"GET departments/{departmentID}/resources", "POST departments/{departmentID}/resources", "PATCH departments/{departmentID}/resources/{resourceID}",
		"POST departments/{departmentID}/schedule-preview", "POST departments/{departmentID}/tariff-preview":
		return role == "manager"
	}
	return false
}

func checkOperation(w http.ResponseWriter, r *http.Request, a Admin) bool {
	if a.ID == "" || !canUseOperation(a.Role, r.Method, chi.RouteContext(r.Context()).RoutePattern()) {
		Fail(w, Err(403, "forbidden", "Для этой операции недостаточно прав"))
		return false
	}
	return true
}
