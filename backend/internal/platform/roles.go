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

// Only registered operations receive staff privileges. Unlisted routes
// are denied even to administrators until a role policy is assigned.
func canUseOperation(role, method, pattern string) bool {
	path, ok := strings.CutPrefix(pattern, "/api/v1/admin/")
	if !ok || !ValidStaffRole(role) {
		return false
	}
	switch method + " " + path {
	case "DELETE sessions/current",
		"DELETE sessions/{sessionID}",
		"GET baths",
		"GET baths/{bathID}",
		"GET baths/{bathID}/departments",
		"GET departments/{departmentID}",
		"GET me",
		"GET sessions",
		"PUT me/password":
		return true
	case "GET audit",
		"GET operations",
		"GET operations/issues",
		"GET orders",
		"GET orders/{orderID}",
		"GET orders/{orderID}/history",
		"GET orders/{orderID}/payments",
		"GET orders/{orderID}/settlement",
		"POST baths",
		"POST cashier/holds/{orderID}/handoff",
		"POST closures",
		"POST closures/preview",
		"POST closures/{closureID}/orders/{orderID}/contact",
		"POST closures/{closureID}/resume",
		"POST orders/payment-links",
		"POST orders/search",
		"POST orders/staff-bookings",
		"POST orders/{orderID}/cancel",
		"POST orders/{orderID}/cancellation-review",
		"POST orders/{orderID}/manual-exit",
		"POST orders/{orderID}/notes",
		"POST orders/{orderID}/recover",
		"POST orders/{orderID}/refund",
		"POST orders/{orderID}/refund-preview",
		"POST orders/{orderID}/reschedule",
		"POST orders/{orderID}/reschedule-preview",
		"POST orders/{orderID}/revoke-link",
		"POST orders/{orderID}/tender-correction",
		"POST orders/{orderID}/visit-correction":
		return role == "owner" || role == "admin"
	case "PATCH departments/{departmentID}/layout/draft",
		"PATCH departments/{departmentID}/resources/{resourceID}",
		"POST departments/{departmentID}/layout/discard",
		"POST departments/{departmentID}/layout/publish",
		"POST departments/{departmentID}/resources":
		return role == "owner" || role == "manager"
	case "DELETE resource-blocks/{blockID}",
		"GET baths/{bathID}/readiness",
		"GET booking-coverage",
		"GET departments/{departmentID}/booking-policy",
		"GET departments/{departmentID}/history",
		"GET departments/{departmentID}/info",
		"GET departments/{departmentID}/layout",
		"GET departments/{departmentID}/layout/versions",
		"GET departments/{departmentID}/layout/versions/{layoutVersion}",
		"GET departments/{departmentID}/readiness",
		"GET departments/{departmentID}/resources",
		"GET resource-blocks",
		"GET tariffs/{departmentID}",
		"PATCH baths/{bathID}",
		"PATCH departments/{departmentID}",
		"PATCH departments/{departmentID}/booking-policy",
		"PATCH resource-blocks/{blockID}",
		"POST baths/{bathID}/departments",
		"POST booking-changes/apply",
		"POST booking-changes/preview",
		"POST departments/{departmentID}/schedule-preview",
		"POST departments/{departmentID}/sync-retry",
		"POST departments/{departmentID}/tariff-preview",
		"POST resource-blocks",
		"POST resource-blocks/preview",
		"POST resource-blocks/release",
		"POST resource-blocks/{blockID}/release",
		"PUT departments/{departmentID}/info",
		"PUT departments/{departmentID}/extras",
		"PUT schedules/{departmentID}",
		"PUT tariffs/{departmentID}",
		"PUT walkins/{infoID}":
		return role == "owner" || role == "admin" || role == "manager"
	case "GET departments/{departmentID}/extras", "GET departments/{departmentID}/extras/issued", "GET departments/{departmentID}/occupancy",
		"GET schedules/{departmentID}",
		"GET walkins/{infoID}":
		return role == "owner" || role == "admin" || role == "manager" || role == "cashier"
	case "POST visitor-recovery", "GET employees",
		"GET employees/{employeeID}",
		"GET security-events",
		"PATCH employees/{employeeID}",
		"POST employees":
		return role == "owner"
	case "GET reports/acquiring",
		"GET reports/accounting.csv",
		"GET reports/daily",
		"GET reports/orders",
		"GET reports/period",
		"GET reports/refunds",
		"GET reports/sales",
		"GET reports/snapshots",
		"GET reports/snapshots/{snapshotID}",
		"POST reports/snapshots":
		return role == "owner" || role == "admin" || role == "accountant"
	case "POST tickets/lookup",
		"POST tickets/verify",
		"POST tickets/visit":
		return role == "owner" || role == "admin" || role == "cashier" || role == "controller"
	case "GET cashier/shifts",
		"GET cashier/shifts/{shiftID}",
		"GET cashier/shifts/{shiftID}/sales":
		return role == "owner" || role == "admin" || role == "cashier" || role == "accountant"
	case "POST departments/{departmentID}/extras/sales", "POST departments/{departmentID}/extras/return", "GET cashier/handoffs",
		"GET cashier/holds",
		"GET cashier/holds/{orderID}",
		"GET closures",
		"GET closures/{closureID}/orders",
		"GET orders/{orderID}/checkout",
		"POST cashier/picks",
		"POST cashier/holds",
		"POST cashier/holds/{orderID}/accept",
		"POST cashier/holds/{orderID}/confirm",
		"POST cashier/holds/{orderID}/release",
		"POST cashier/shifts",
		"POST cashier/shifts/{shiftID}/close",
		"POST closures/{closureID}/orders/{orderID}/settle",
		"GET orders/{orderID}/mail", "POST orders/{orderID}/mail",
		"POST orders/{orderID}/visitor-code",
		"POST orders/{orderID}/checkout",
		"POST orders/{orderID}/overtime",
		"POST walkins/{infoID}/sales":
		return role == "owner" || role == "admin" || role == "cashier"
	case "GET visits":
		return role == "owner" || role == "admin" || role == "manager" || role == "cashier" || role == "controller"
	}
	return false
}

func CheckOperation(w http.ResponseWriter, r *http.Request, a Admin) bool {
	if a.ID == "" || !canUseOperation(a.Role, r.Method, chi.RouteContext(r.Context()).RoutePattern()) {
		Fail(w, Err(403, "forbidden", "Для этой операции недостаточно прав"))
		return false
	}
	return true
}
