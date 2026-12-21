package identity

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"
)

// Supply the IP counter without exhausting the shared Redis budget in CI.
type exhaustedVisitorBudget struct{}

func (exhaustedVisitorBudget) DialHook(next redis.DialHook) redis.DialHook { return next }
func (exhaustedVisitorBudget) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}
func (exhaustedVisitorBudget) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		if cmd.Name() == "evalsha" && cmd.Args()[1] == rateScript.Hash() {
			cmd.(*redis.Cmd).SetVal(int64(41))
			return nil
		}
		return next(ctx, cmd)
	}
}

func TestVisitorVerifyIPLimitRetryAfter(t *testing.T) {
	client := redis.NewClient(&redis.Options{})
	defer client.Close()
	client.AddHook(exhaustedVisitorBudget{})
	service := Service{Redis: client}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/visitor/verify", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	service.visitorWrite(w, req)
	require.Equal(t, http.StatusTooManyRequests, w.Code)
	require.Equal(t, "60", w.Header().Get("Retry-After"))
	require.Contains(t, w.Body.String(), "rate_limited")
}
