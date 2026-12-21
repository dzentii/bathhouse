package acquiring

import (
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"strings"
)

type Account struct {
	Mode         string `json:"mode"`
	User         string `json:"user"`
	Password     string `json:"password"`
	Secret       string `json:"callback_key,omitempty"`
	LocalPolling bool   `json:"local_polling,omitempty"`
	Return       string `json:"return_url"`
	Organization string `json:"organization"`
}
type Accounts map[int]Account

func Load(path string, emulator bool) (Accounts, error) {
	if path == "" && !emulator {
		return Accounts{}, nil
	}
	invalid := errors.New("invalid acquiring configuration")
	f, e := os.Open(path)
	if e != nil {
		return nil, invalid
	}
	defer f.Close()
	info, e := f.Stat()
	if e != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 65536 {
		return nil, invalid
	}
	var accounts Accounts
	d := json.NewDecoder(f)
	d.DisallowUnknownFields()
	if d.Decode(&accounts) != nil || d.Decode(new(any)) != io.EOF || len(accounts) == 0 {
		return nil, invalid
	}
	for bath, a := range accounts {
		u, e := url.Parse(a.Return)
		if bath < 1 || e != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || a.User == "" || len(a.Password) < 12 || a.Organization == "" {
			return nil, invalid
		}
		// The loopback URL is a browser destination only. The bank client
		// still talks to the fixed HTTPS test gateway for every operation.
		if a.LocalPolling {
			if emulator || a.Mode != "alfa_test" || os.Getenv("APP_ENV") != "development" ||
				os.Getenv("ALLOW_ALFA_TEST") != "1" || a.Secret != "" ||
				a.Return != "http://localhost:4200/result/" || strings.HasPrefix(a.User, "local-") {
				return nil, invalid
			}
			continue
		}
		if len(a.Secret) < 32 {
			return nil, invalid
		}
		switch a.Mode {
		case "alfa_emulator":
			if u.Scheme != "http" || u.Hostname() != "127.0.0.1" || !strings.HasPrefix(a.User, "local-") {
				return nil, invalid
			}
		case "alfa_test":
			if emulator || u.Scheme != "https" || strings.HasPrefix(a.User, "local-") || os.Getenv("ALLOW_ALFA_TEST") != "1" {
				return nil, invalid
			}
		default:
			return nil, invalid
		}
	}
	return accounts, nil
}
func (a Account) Client() Client {
	c := Client{User: a.User, Password: a.Password, Secret: a.Secret, Return: a.Return}
	switch a.Mode {
	case "alfa_test":
		c.Origin = TestOrigin
		c.Public = TestOrigin
	case "alfa_emulator":
		c.Origin = EmulatorOrigin
		c.Public = PublicOrigin
	}
	return c
}
