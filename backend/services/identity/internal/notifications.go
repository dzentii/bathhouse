package identity

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/google/uuid"
)

func (s *Service) inbox() string {
	if s.Config.Env != "development" {
		return ""
	}
	dir := os.Getenv("VISITOR_TEST_INBOX")
	if !filepath.IsAbs(dir) {
		return ""
	}
	return dir
}

func (s *Service) notifications(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var cleanup time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			if now.After(cleanup) {
				_, _ = s.DB.Exec(ctx, `DELETE FROM visitor_sessions WHERE expires_at<=now(); DELETE FROM visitor_codes WHERE created_at<now()-interval '31 minutes'`)
			}
			if dir := s.inbox(); dir != "" {
				for i := 0; i < 20; i++ {
					if !s.deliver(ctx, dir) {
						break
					}
				}
				if now.After(cleanup) {
					files, _ := filepath.Glob(filepath.Join(dir, "*.otp"))
					for _, f := range files {
						if uuid.Validate(strings.TrimSuffix(filepath.Base(f), ".otp")) != nil {
							continue
						}
						if st, e := os.Lstat(f); e == nil && now.Sub(st.ModTime()) > 3*time.Minute {
							_ = os.Remove(f)
						}
					}
				}
			}
			if now.After(cleanup) {
				cleanup = now.Add(time.Minute)
			}
		}
	}
}

func (s *Service) deliver(ctx context.Context, dir string) bool {
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return false
	}
	defer tx.Rollback(ctx)
	var id string
	var data []byte
	e = tx.QueryRow(ctx, `SELECT n.id::text,payload FROM visitor_notifications n JOIN visitor_codes c USING(id)
 WHERE payload IS NOT NULL AND attempts<6 AND next_try<=now() AND NOT used AND created_at>now()-interval '3 minutes'
 ORDER BY next_try LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&id, &data)
	if e != nil {
		return false
	}
	plain, e := platform.OpenNotification(s.Config.InternalKey, data)
	if e == nil {
		e = deliverFile(dir, id, plain)
	}
	if e != nil {
		_, e = tx.Exec(ctx, `UPDATE visitor_notifications SET attempts=attempts+1,next_try=now()+interval '2 seconds'*(1<<attempts) WHERE id=$1`, id)
	} else {
		_, e = tx.Exec(ctx, `UPDATE visitor_notifications SET payload=NULL, delivered_at=now() WHERE id=$1`, id)
	}
	return e == nil && tx.Commit(ctx) == nil
}

func deliverFile(dir, id string, data []byte) error {
	st, e := os.Lstat(dir)
	if e != nil || !st.IsDir() || st.Mode().Perm()&0077 != 0 {
		return errors.New("private inbox required")
	}
	f, e := os.CreateTemp(dir, ".delivery-")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	_, e = f.Write(data)
	ce := f.Close()
	if e != nil {
		return e
	}
	if ce != nil {
		return ce
	}
	e = os.Link(f.Name(), filepath.Join(dir, id+".otp"))
	if os.IsExist(e) {
		return nil
	}
	return e
}
