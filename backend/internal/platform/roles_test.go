package platform

import (
	"github.com/stretchr/testify/require"
	"go.yaml.in/yaml/v3"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestRoleBoundaries(t *testing.T) {
	for _, c := range []struct{ method, path, allowed string }{
		{"POST", "tickets/verify", "cashier"},
		{"POST", "tickets/lookup", "cashier"},
		{"POST", "cashier/holds/{orderID}/confirm", "cashier"},
		{"GET", "booking-coverage", "manager"},
		{"GET", "baths/{bathID}/readiness", "manager"},
		{"POST", "booking-changes/preview", "manager"},
		{"POST", "booking-changes/apply", "manager"},
		{"GET", "closures", "cashier"},
		{"GET", "closures/{closureID}/orders", "cashier"},
		{"POST", "closures/{closureID}/orders/{orderID}/settle", "cashier"},
		{"POST", "closures/{closureID}/orders/{orderID}/contact", ""},
		{"POST", "closures", ""},
		{"POST", "closures/preview", ""},
		{"POST", "closures/{closureID}/resume", ""},
		{"GET", "cashier/handoffs", "cashier"},
		{"POST", "cashier/holds/{orderID}/accept", "cashier"},
		{"POST", "cashier/holds/{orderID}/handoff", ""},
		{"POST", "orders/{orderID}/tender-correction", ""},
		{"PATCH", "departments/{departmentID}/layout/draft", "manager"},
		{"GET", "reports/orders", "accountant"},
		{"GET", "reports/acquiring", "accountant"},
		{"GET", "reports/refunds", "accountant"},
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

func TestOpenAPIStaffMatrix(t *testing.T) {
	raw, err := os.ReadFile("../../api/openapi.yaml")
	require.NoError(t, err)
	var doc struct {
		Paths map[string]map[string]yaml.Node `yaml:"paths"`
	}
	require.NoError(t, yaml.Unmarshal(raw, &doc))
	roles := []string{"owner", "admin", "manager", "cashier", "accountant", "controller"}
	checked := 0
	for path, methods := range doc.Paths {
		if !strings.HasPrefix(path, "/api/v1/admin/") {
			continue
		}
		for method, node := range methods {
			if !slices.Contains([]string{"get", "post", "delete", "put", "patch", "options", "head", "trace"}, method) {
				continue
			}
			var op struct {
				Roles []string `yaml:"x-staff-roles"`
			}
			require.NoError(t, node.Decode(&op))
			require.NotNil(t, op.Roles, "%s %s", method, path)
			if len(op.Roles) == 0 {
				require.Equal(t, "post /api/v1/admin/sessions", method+" "+path)
			}
			for _, allowed := range op.Roles {
				require.Contains(t, roles, allowed)
			}
			for _, role := range roles {
				require.Equal(t, slices.Contains(op.Roles, role), canUseOperation(role, strings.ToUpper(method), path), "%s %s %s", role, method, path)
			}
			checked++
		}
	}
	for _, role := range roles {
		require.False(t, canUseOperation(role, "POST", "/api/v1/admin/unclassified"))
	}
	require.Positive(t, checked)
	t.Logf("checked %d operations for %d roles", checked, len(roles))
}
