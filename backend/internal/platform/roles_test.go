package platform

import "testing"

func TestRoleBoundaries(t *testing.T) {
	for _, c := range []struct{ method, path, allowed string }{
		{"POST", "tickets/verify", "cashier"},
		{"POST", "cashier/holds/{orderID}/confirm", "cashier"},
		{"PATCH", "departments/{departmentID}/layout/draft", "manager"},
		{"GET", "reports/orders", "accountant"},
		{"GET", "orders/{orderID}/payments", ""},
		{"GET", "orders/{orderID}/history", ""},
		{"GET", "audit", ""},
		{"GET", "new-admin-operation", ""},
	} {
		for _, role := range []string{"cashier", "manager", "accountant", "other"} {
			if canUseOperation(role, c.method, "/api/v1/admin/"+c.path) != (c.allowed == role) {
				t.Errorf("%s %s %s", role, c.method, c.path)
			}
		}
	}
}
