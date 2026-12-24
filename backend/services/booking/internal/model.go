package booking

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"time"
	_ "time/tzdata"
)

var Location = func() *time.Location {
	l, e := time.LoadLocation("Asia/Yekaterinburg")
	if e != nil {
		panic(e)
	}
	return l
}()

type Guest struct {
	Age   int `json:"age" validate:"min=0,max=120"`
	Count int `json:"count" validate:"min=1,max=100"`
}
type Buyer struct {
	Email string `json:"email,omitempty" validate:"omitempty,max=254"`
	Name  string `json:"name,omitempty" validate:"required,min=1,max=100"`
	Phone string `json:"phone,omitempty" validate:"required,min=10,max=32"`
}
type Selection struct {
	Guardians    []int     `json:"guardian_seats,omitempty" validate:"omitempty,min=1,max=1000,dive,min=1,max=100"`
	DepartmentID string    `json:"department_id" validate:"required,max=80"`
	ResourceIDs  []string  `json:"resource_ids" validate:"required,min=1,max=100,dive,max=100"`
	StartsAt     time.Time `json:"starts_at" validate:"required"`
	EndsAt       time.Time `json:"ends_at" validate:"required"`
	Guests       []Guest   `json:"guests" validate:"required,min=1,max=100,dive"`
}
type Resource struct {
	Version int64  `json:"version,omitempty"`
	Active  *bool  `json:"active,omitempty"`
	ID      string `json:"id"`
	Label   string `json:"label"`
	X       int    `json:"x"`
	Y       int    `json:"y"`
	State   string `json:"state,omitempty"`
}
type Slot struct {
	Channel string `json:"channel,omitempty"`
	Start   string `json:"start"`
	End     string `json:"end"`
	Gender  string `json:"gender"`
}
type Schedule struct {
	Week       map[string][]Slot `json:"week"`
	Exceptions map[string][]Slot `json:"exceptions"`
	Calendar   map[string]string `json:"calendar"`
}
type Tariff struct {
	Benefits        []Benefit `json:"benefits,omitempty"`
	ID              string    `json:"id"`
	ValidFrom       string    `json:"valid_from"`
	ValidUntil      string    `json:"valid_until"`
	DayTypes        []string  `json:"day_types"`
	StartMinute     int       `json:"start_minute"`
	EndMinute       int       `json:"end_minute"`
	DurationMinutes int       `json:"duration_minutes"`
	Adult           int64     `json:"adult_kopecks"`
	Child           int64     `json:"child_kopecks"`
	Hourly          int64     `json:"hourly_kopecks"`
	ExtraHourly     int64     `json:"extra_hourly_kopecks"`
}
type Tariffs struct {
	Rules []Tariff `json:"rules"`
}
type OvertimeRate struct {
	Minutes int `json:"overtime_minutes,omitempty" validate:"omitempty,min=1,max=1440"`
	Rate    int `json:"overtime_kopecks,omitempty" validate:"min=0,max=100000000"`
}
type AdmissionPolicy struct {
	AgeSchedule []AgeChange `json:"age_schedule,omitempty"`
	AgePolicy
	DepositPercent int      `json:"sauna_deposit_percent"`
	OnlineIDs      []string `json:"online_resource_ids"`
	CounterIDs     []string `json:"counter_resource_ids"`
	ReleaseBefore  int      `json:"release_before_minutes"`
	ExtraFromAge   *int     `json:"sauna_extra_from_age,omitempty"`
	OvertimeRate
	WebHoldMinutes   int `json:"web_hold_minutes"`
	CashHoldMinutes  int `json:"cash_hold_minutes"`
	EntryLeadMinutes int `json:"entry_lead_minutes"`
	AdvanceDays      int `json:"advance_days"`
	MaxOrderSeats    int `json:"max_order_seats"`
}
type Department struct {
	PublishAt    *time.Time `json:"layout_publish_at,omitempty"`
	PendingSeats []string   `json:"-"`
	AdmissionPolicy
	OnlineSalesEnabled  bool       `json:"online_sales_enabled"`
	SalesPausedUntil    *time.Time `json:"sales_paused_until"`
	SalesPauseReason    string     `json:"sales_pause_reason"`
	ServerTime          time.Time  `json:"-"`
	Archived            bool       `json:"archived"`
	CatalogVersion      int64      `json:"catalog_version"`
	PolicyVersion       int64      `json:"policy_version"`
	SchemeVersion       int64      `json:"scheme_version"`
	ID                  string     `json:"id"`
	BathID              int        `json:"bath_id"`
	BathName            string     `json:"bath_name"`
	BathAddress         string     `json:"bath_address"`
	Name                string     `json:"name"`
	Mode                string     `json:"mode"`
	BaseGuests          int        `json:"base_guests"`
	MaxGuests           int        `json:"max_guests"`
	MinDurationMinutes  int        `json:"min_duration_minutes"`
	DurationStepMinutes int        `json:"duration_step_minutes"`
	StartStepMinutes    int        `json:"start_step_minutes"`
	BufferMinutes       int        `json:"buffer_minutes"`
	Schedule            Schedule   `json:"schedule"`
	Tariffs             Tariffs    `json:"tariffs"`
	ScheduleVersion     int64      `json:"schedule_version"`
	TariffVersion       int64      `json:"tariff_version"`
}
type PriceLine struct {
	Description string `json:"description"`
	TariffID    string `json:"tariff_id"`
	Minutes     int    `json:"minutes"`
	Count       int    `json:"count"`
	Rate        int64  `json:"rate_kopecks"`
	Numerator   int64  `json:"numerator"`
	Denominator int64  `json:"denominator"`
}
type Quote struct {
	AgeChecks  int              `json:"age_checks,omitempty"`
	Benefits   []Benefit        `json:"benefits,omitempty"`
	Applied    []BenefitSeat    `json:"benefit_seats,omitempty"`
	ExtraFrom  *int             `json:"extra_from_age,omitempty"`
	BaseGuests int              `json:"base_guests,omitempty"`
	Groups     []AdmissionGroup `json:"admission_groups,omitempty"`
	Deposit    int64            `json:"deposit_kopecks,omitempty"`
	Ages       *AgePolicy       `json:"age_policy,omitempty"`
	OvertimeRate
	DepartmentID    string      `json:"department_id"`
	BathID          int         `json:"bath_id"`
	BathName        string      `json:"bath_name"`
	BathAddress     string      `json:"bath_address"`
	DepartmentName  string      `json:"department_name"`
	Mode            string      `json:"mode"`
	StartsAt        time.Time   `json:"starts_at"`
	EndsAt          time.Time   `json:"ends_at"`
	Resources       []Resource  `json:"resources"`
	Guests          []Guest     `json:"guests"`
	Gender          string      `json:"gender"`
	Lines           []PriceLine `json:"lines"`
	Amount          int64       `json:"amount_kopecks"`
	Currency        string      `json:"currency"`
	PriceHash       string      `json:"price_hash"`
	ScheduleVersion int64       `json:"schedule_version"`
	TariffVersion   int64       `json:"tariff_version"`
	Preliminary     bool        `json:"preliminary"`
}
type Order struct {
	ShiftNumber           *string         `json:"shift_number,omitempty"`
	HandoffNumber         *string         `json:"handoff_shift_number,omitempty"`
	Number                string          `json:"order_number,omitempty"`
	MovePaid              int64           `json:"move_paid_kopecks,omitempty"`
	PendingMove           *moveOffer      `json:"pending_move,omitempty"`
	VisitorID             string          `json:"-"`
	ClosureDue            int64           `json:"closure_due_kopecks,omitempty"`
	ClosureReason         string          `json:"closure_reason,omitempty"`
	HandoffShift          *string         `json:"handoff_shift_id,omitempty"`
	Generation            int             `json:"-"`
	MoveRefund            int64           `json:"move_refund_kopecks,omitempty"`
	DepositPaid           int64           `json:"deposit_paid_kopecks,omitempty"`
	BalancePaidAt         *time.Time      `json:"balance_paid_at,omitempty"`
	BalanceDue            int64           `json:"balance_due_kopecks,omitempty"`
	Returned              []int           `json:"returned_seats,omitempty"`
	Refunded              int64           `json:"refunded_kopecks,omitempty"`
	ShiftID               *string         `json:"shift_id,omitempty"`
	PaymentLinkStatus     string          `json:"payment_link_status,omitempty"`
	CancellationRequested *time.Time      `json:"cancellation_requested_at,omitempty"`
	CancellationReviewed  *time.Time      `json:"cancellation_reviewed_at,omitempty"`
	TestTender            string          `json:"test_tender,omitempty"`
	BookingSource         string          `json:"booking_source"`
	StaffActorID          *string         `json:"staff_actor_id,omitempty"`
	Version               int64           `json:"version"`
	Payment               *PaymentSummary `json:"payment,omitempty"`
	AccessExpiresAt       time.Time       `json:"access_expires_at"`
	ContactsPurgedAt      *time.Time      `json:"contacts_purged_at,omitempty"`
	ID                    string          `json:"id"`
	DepartmentID          string          `json:"department_id"`
	Status                string          `json:"status"`
	Selection             Selection       `json:"selection"`
	Buyer                 Buyer           `json:"buyer"`
	Quote                 Quote           `json:"quote"`
	Amount                int64           `json:"amount_kopecks"`
	CreatedAt             time.Time       `json:"created_at"`
	HeldAt                *time.Time      `json:"held_at,omitempty"`
	ExpiresAt             *time.Time      `json:"expires_at,omitempty"`
	ProcessingUntil       *time.Time      `json:"processing_until,omitempty"`
	ConfirmedAt           *time.Time      `json:"confirmed_at,omitempty"`
	TicketExpiresAt       *time.Time      `json:"ticket_expires_at,omitempty"`
	AccessHash            string          `json:"-"`
	RequestHash           string          `json:"-"`
	TicketURL             string          `json:"ticket_url,omitempty"`
	ServerTime            time.Time       `json:"server_time"`
}

func capability(id, key, purpose string) string {
	h := hmac.New(sha256.New, []byte(key))
	h.Write([]byte(purpose + ":" + id))
	return hex.EncodeToString(h.Sum(nil))
}
func bytesJSON(v any) []byte { b, _ := json.Marshal(v); return b }

// Customer checkout closes before the deadline for in-flight confirmations.
func (o Order) holdDeadline() time.Time {
	if o.ProcessingUntil != nil {
		return *o.ProcessingUntil
	}
	if o.ExpiresAt != nil {
		return *o.ExpiresAt
	}
	return time.Time{}
}
