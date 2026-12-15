package booking

import (
	"context"
	"net/http"
	"net/url"
	"sort"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/jackc/pgx/v5"
)

const maxReportDays = 14

type reportDay struct {
	Date   string       `json:"date"`
	Totals dailyMetrics `json:"totals"`
}

func parseReportPeriod(query url.Values) (time.Time, time.Time, error) {
	from, err := parseReportDate(query, "from")
	if err != nil {
		return from, time.Time{}, err
	}
	to, err := parseReportDate(query, "to")
	if err != nil {
		return from, to, err
	}
	if to.Before(from) || !to.Before(from.AddDate(0, 0, maxReportDays)) {
		return from, to, platform.Bad("Период from..to должен содержать от 1 до 14 календарных дней включительно")
	}
	return from, to, nil
}

func (s *Service) periodReport(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	from, to, err := parseReportPeriod(query)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	filters, err := parseReportFilters(query)
	if err != nil {
		platform.Fail(w, err)
		return
	}

	result, err := s.calculatePeriod(r.Context(), from, to, filters)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, result)
}

type periodResult struct {
	Performance  *performance      `json:"performance,omitempty"`
	From         string            `json:"from"`
	To           string            `json:"to"`
	TimeZone     string            `json:"time_zone"`
	Currency     string            `json:"currency"`
	TestMode     bool              `json:"test_mode"`
	Totals       dailyMetrics      `json:"totals"`
	Days         []reportDay       `json:"days"`
	Departments  []dailyDepartment `json:"departments"`
	calculatedAt time.Time
}

func (s *Service) calculatePeriod(ctx context.Context, from, to time.Time, filters reportFilters) (periodResult, error) {
	var result periodResult
	tx, err := s.DB.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return result, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err = tx.QueryRow(ctx, "SELECT transaction_timestamp()").Scan(&result.calculatedAt); err != nil {
		return result, err
	}
	days := make([]reportDay, 0, maxReportDays)
	byDepartment := make(map[string]dailyDepartment)
	var totals dailyMetrics
	for date := from; !date.After(to); date = date.AddDate(0, 0, 1) {
		departments, metrics, err := loadDailyReport(ctx, tx, date, filters)
		if err != nil {
			return result, err
		}
		days = append(days, reportDay{Date: date.Format(time.DateOnly), Totals: metrics})
		totals.add(metrics)
		for _, d := range departments {
			d.dailyMetrics.add(byDepartment[d.DepartmentID].dailyMetrics)
			byDepartment[d.DepartmentID] = d
		}
	}
	departments := make([]dailyDepartment, 0, len(byDepartment))
	for _, d := range byDepartment {
		departments = append(departments, d)
	}
	sort.Slice(departments, func(i, j int) bool {
		if departments[i].BathID != departments[j].BathID {
			return departments[i].BathID < departments[j].BathID
		}
		return departments[i].DepartmentID < departments[j].DepartmentID
	})
	result.From, result.To = from.Format(time.DateOnly), to.Format(time.DateOnly)
	result.TimeZone, result.Currency, result.TestMode = Location.String(), "RUB", true
	result.Totals, result.Days, result.Departments = totals, days, departments
	result.Performance, err = loadPerformance(ctx, tx, from, to, result.calculatedAt, filters)
	if err != nil {
		return result, err
	}
	return result, tx.Commit(ctx)
}
