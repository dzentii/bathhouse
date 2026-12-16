package identity

import (
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
	"golang.org/x/crypto/bcrypt"
)

var errOwner = errors.New("owner initialization refused")

// Only init-owner may provision a production owner. An environment change
// must never create a second administrator or reactivate a blocked account.
func (s *Service) Bootstrap(ctx context.Context) error {
	return s.provision(ctx, false, s.Config.AdminUser, s.Config.AdminPassword)
}

func (s *Service) provision(ctx context.Context, explicit bool, username, password string) error {
	live := s.Config.LiveDeployment
	if explicit && !live {
		return errOwner
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "LOCK TABLE admins IN SHARE ROW EXCLUSIVE MODE"); err != nil {
		return err
	}
	var populated, active, initialized bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM admins),
 EXISTS(SELECT FROM admins WHERE active AND role='owner'),
 EXISTS(SELECT FROM employee_audit WHERE action='employee.owner_initialized')`).Scan(&populated, &active, &initialized); err != nil {
		return err
	}
	if populated || initialized {
		if explicit || !active || live != initialized {
			return errOwner
		}
		return nil
	}
	if live != explicit || !platform.SafeText(username, 3, 80, false) || strings.TrimSpace(username) != username ||
		!validPassword(password) || utf8.RuneCountInString(password) < 12 || strings.TrimSpace(password) == "" {
		return errOwner
	}
	h, err := bcrypt.GenerateFromPassword([]byte(password), 12)
	if err != nil {
		return err
	}
	id := uuid.NewString()
	if _, err = tx.Exec(ctx, `INSERT INTO admins(id,username,password_hash,display_name,role) VALUES($1,$2,$3,$2,'owner')`, id, username, string(h)); err != nil {
		return err
	}
	if live {
		if err = employeeAuditDetails(ctx, tx, id, id, "employee.owner_initialized", nil, map[string]string{"role": "owner"}); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func ownerInput(r io.Reader) (string, string, error) {
	data, err := io.ReadAll(io.LimitReader(r, 401))
	if err != nil || len(data) > 400 || !utf8.Valid(data) {
		return "", "", errOwner
	}
	fields := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	if len(fields) != 2 || strings.ContainsAny(fields[1], "\r\x00") {
		return "", "", errOwner
	}
	return fields[0], fields[1], nil
}

func InitOwner(ctx context.Context) error {
	c, err := platform.Load("identity")
	if err != nil || !c.LiveDeployment {
		return &platform.StartupError{Stage: "init-owner requires production identity configuration"}
	}
	user, password, err := ownerInput(os.Stdin)
	if err != nil {
		return &platform.StartupError{Stage: "invalid owner input"}
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	db, err := platform.DB(ctx, c.DatabaseURL)
	if err != nil {
		return &platform.StartupError{Stage: "identity database unavailable"}
	}
	defer db.Close()
	s := Service{DB: db, Config: c}
	if s.provision(ctx, true, user, password) != nil {
		return &platform.StartupError{Stage: "owner initialization refused; check input, schema and existing staff"}
	}
	return nil
}
