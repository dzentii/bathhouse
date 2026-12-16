package identity

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/bcrypt"
)

func TestOwnerInput(t *testing.T) {
	password := platform.RandomToken()
	for _, input := range []string{"", "name\n" + password + "\nextra", strings.Repeat("x", 401), "user\n" + password + "\r\n"} {
		_, _, err := ownerInput(strings.NewReader(input))
		require.Error(t, err)
	}
	user, p, err := ownerInput(strings.NewReader("operator\n" + password + "\n"))
	require.NoError(t, err)
	require.Equal(t, "operator", user)
	require.True(t, p == password)
}

func TestOwnerInitRace(t *testing.T) {
	dsn := os.Getenv("BANYA_OWNER_TEST_DB")
	if dsn == "" {
		t.Skip("requires isolated empty owner database")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, dsn)
	require.NoError(t, err)
	defer db.Close()
	require.Equal(t, "owner_test", db.Config().ConnConfig.Database)
	s := Service{DB: db, Config: platform.Config{LiveDeployment: true}}
	require.ErrorIs(t, s.Bootstrap(ctx), errOwner)
	require.ErrorIs(t, s.provision(ctx, true, "operator", strings.Repeat("я", 8)), errOwner)
	pass := platform.RandomToken()
	done := make(chan error, 2)
	for _, name := range []string{"first", "second"} {
		go func() { done <- s.provision(ctx, true, name, pass) }()
	}
	a, b := <-done, <-done
	if a != nil {
		a, b = b, a
	}
	require.NoError(t, a)
	require.ErrorIs(t, b, errOwner)
	require.NoError(t, s.Bootstrap(ctx))
	require.ErrorIs(t, s.provision(ctx, true, "replacement", platform.RandomToken()), errOwner)
	var count, audits int
	var hash string
	require.NoError(t, db.QueryRow(ctx, `SELECT count(*),min(password_hash),(SELECT count(*) FROM employee_audit WHERE action='employee.owner_initialized' AND actor_id=employee_id) FROM admins WHERE role='owner'`).Scan(&count, &hash, &audits))
	require.Equal(t, 1, count)
	require.Equal(t, 1, audits)
	require.NoError(t, bcrypt.CompareHashAndPassword([]byte(hash), []byte(pass)))
	s.Config = platform.Config{AdminUser: "another", AdminPassword: platform.RandomToken()}
	require.ErrorIs(t, s.Bootstrap(ctx), errOwner)
	_, err = db.Exec(ctx, "UPDATE admins SET active=false")
	require.NoError(t, err)
	s.Config.LiveDeployment = true
	require.ErrorIs(t, s.Bootstrap(ctx), errOwner)
	require.ErrorIs(t, s.provision(ctx, true, "replacement", pass), errOwner)
	require.NoError(t, db.QueryRow(ctx, "SELECT count(*) FROM admins").Scan(&count))
	require.Equal(t, 1, count)
}
