package platform

import (
	"github.com/stretchr/testify/require"
	"testing"
)

func TestServiceSecurityConfig(t *testing.T) {
	for k, v := range map[string]string{
		"APP_ENV": "production", "DATABASE_URL": "postgres://db/example", "COOKIE_SECURE": "true",
		"INTERNAL_API_KEY": RandomToken(), "TICKET_TOKEN_KEY": RandomToken(), "ORDER_TOKEN_KEY": RandomToken(),
		"PUBLIC_URL": "https://example.test", "ALLOWED_ORIGIN": "https://ui.example.test",
		"ADMIN_USERNAME": "operator", "ADMIN_PASSWORD": RandomToken(), "VISITOR_TEST_INBOX": "",
	} {
		t.Setenv(k, v)
	}
	c, err := Load("booking")
	require.NoError(t, err)
	for _, origin := range []string{"null", "*", "http://ui.example.test", "https://example.test/path", "https://name@example.test", "https://example.test?", "https://example.test#"} {
		t.Run(origin, func(t *testing.T) {
			t.Setenv("ALLOWED_ORIGIN", origin)
			_, err := Load("booking")
			require.Error(t, err)
		})
	}
	for _, key := range []string{"ORDER_TOKEN_KEY", "TICKET_TOKEN_KEY"} {
		t.Run(key, func(t *testing.T) { t.Setenv(key, c.InternalKey); _, err := Load("booking"); require.Error(t, err) })
	}
	_, err = Load("identity")
	require.NoError(t, err)
	t.Setenv("VISITOR_TEST_INBOX", t.TempDir())
	_, err = Load("identity")
	require.Error(t, err)
	t.Setenv("APP_ENV", "development")
	t.Setenv("ALLOWED_ORIGIN", "http://localhost:4200")
	_, err = Load("identity")
	require.NoError(t, err)
}
