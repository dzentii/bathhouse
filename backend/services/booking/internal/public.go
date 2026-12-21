package booking

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"

	"banya.local/backend/internal/platform"
	"github.com/go-chi/chi/v5"
)

func (s *Service) Routes(r chi.Router) {
	s.cabinetRoutes(r)
	r.With(platform.RequireIdempotency(s.Config.InternalKey)).Post("/api/v1/quotes", s.quote)
	r.With(platform.RequireIdempotency(s.Config.InternalKey)).Post("/api/v1/orders", s.create)
	r.With(s.optionalVisitor, platform.RequireIdempotency(s.Config.InternalKey)).Post("/api/v1/orders/{orderID}/cancellation-request", s.requestCancellation)
	r.With(platform.RequireIdempotency(s.Config.InternalKey)).Post("/api/v1/orders/{orderID}/claim", s.claimPaymentLink)
	r.With(s.optionalVisitor).Get("/api/v1/orders/{orderID}", s.read)
	r.With(s.optionalVisitor, platform.RequireIdempotency(s.Config.InternalKey)).Post("/api/v1/orders/{orderID}/reissue-ticket", s.reissueTicket)
	r.With(s.optionalVisitor, platform.RequireIdempotency(s.Config.InternalKey)).Patch("/api/v1/orders/{orderID}", s.patchOrder)
	r.With(s.optionalVisitor, platform.RequireIdempotency(s.Config.InternalKey)).Post("/api/v1/orders/{orderID}/hold", s.hold)
	r.With(s.optionalVisitor, platform.RequireIdempotency(s.Config.InternalKey)).Post("/api/v1/orders/{orderID}/release", s.release)
	r.Get("/api/v1/walkins/{infoID}", s.publicWalkin)
	r.With(s.optionalVisitor).Get("/api/v1/orders/{orderID}/guest-passes/{seatIndex}", s.sharePass)
	r.Get("/api/v1/closures", s.closureList)
	r.Get("/api/v1/guest-pass", s.guestPass)
	r.Get("/api/v1/tickets/{token}", s.ticket)
	r.Get("/api/v1/tickets/{token}/pdf", s.downloadTicket)
	r.Get("/api/v1/departments/{departmentID}/booking-config", s.config)
	r.Get("/api/v1/departments/{departmentID}/resources", s.resourceList)
	r.Get("/api/v1/departments/{departmentID}/availability", s.available)
	r.Get("/api/v1/departments/{departmentID}/availability-calendar", s.calendar)
	r.Group(func(r chi.Router) {
		r.Use(platform.Internal(s.Config.InternalKey))
		r.With(s.optionalVisitor).Get("/internal/orders/{orderID}/payment-context", s.paymentContext)
		r.Get("/internal/orders/{orderID}/bath", s.orderBath)
		r.Post("/internal/catalog/validate-department", s.validateCatalog)
	})
	r.Group(func(r chi.Router) {
		r.Use(platform.AdminOnly(s.Config), s.authorizeBathRoute, platform.RequireIdempotency(s.Config.InternalKey))
		r.Get("/api/v1/admin/orders/{orderID}/mail", s.mailHistory)
		r.Post("/api/v1/admin/orders/{orderID}/mail", s.resendMail)
		r.Post("/api/v1/admin/orders/{orderID}/visitor-code", s.cashCode)
		r.Get("/api/v1/admin/cashier/shifts/{shiftID}/sales", s.shiftSales)
		r.Get("/api/v1/admin/departments/{departmentID}/extras", s.extras)
		r.Put("/api/v1/admin/departments/{departmentID}/extras", s.extras)
		r.Get("/api/v1/admin/departments/{departmentID}/extras/issued", s.extras)
		r.Post("/api/v1/admin/departments/{departmentID}/extras/sales", s.extras)
		r.Post("/api/v1/admin/departments/{departmentID}/extras/return", s.extras)
		r.Get("/api/v1/admin/cashier/shifts", s.shifts)
		r.Get("/api/v1/admin/cashier/shifts/{shiftID}", s.shifts)
		r.Post("/api/v1/admin/cashier/shifts", s.mutateShift)
		r.Post("/api/v1/admin/cashier/shifts/{shiftID}/close", s.mutateShift)
		r.Get("/api/v1/admin/walkins/{infoID}", s.walkins)
		r.Put("/api/v1/admin/walkins/{infoID}", s.walkins)
		r.Post("/api/v1/admin/walkins/{infoID}/sales", s.walkins)
		r.Post("/api/v1/admin/tickets/visit", s.visit)
		r.Post("/api/v1/admin/tickets/lookup", s.lookupTicket)
		r.Post("/api/v1/admin/orders/{orderID}/manual-exit", s.visit)
		r.Post("/api/v1/admin/orders/{orderID}/visit-correction", s.correctVisit)
		r.Post("/api/v1/admin/orders/{orderID}/overtime", s.payOvertime)
		r.Get("/api/v1/admin/visits", s.visits)
		r.Get("/api/v1/admin/orders/{orderID}/checkout", s.manualCheckoutInfo)
		r.Post("/api/v1/admin/orders/{orderID}/checkout", s.checkoutManual)
		r.Post("/api/v1/admin/orders/{orderID}/refund-preview", s.previewRefund)
		r.Post("/api/v1/admin/orders/{orderID}/refund", s.refund)
		r.Get("/api/v1/admin/orders/{orderID}/settlement", s.settlement)
		r.Get("/api/v1/admin/operations/issues", s.issues)
		r.Get("/api/v1/admin/reports/accounting.csv", s.accountingCSV)
		r.Get("/api/v1/admin/operations", s.operations)
		r.Post("/api/v1/admin/orders/{orderID}/recover", s.recoverOrder)
		r.Get("/api/v1/admin/reports/daily", s.dailyReport)
		r.Get("/api/v1/admin/reports/period", s.periodReport)
		r.Get("/api/v1/admin/reports/orders", s.reportOrderDetails)
		r.Get("/api/v1/admin/reports/snapshots", s.snapshots)
		r.Post("/api/v1/admin/reports/snapshots", s.saveSnapshot)
		r.Get("/api/v1/admin/reports/snapshots/{snapshotID}", s.snapshot)
		r.Post("/api/v1/admin/tickets/verify", s.verifyTicket)
		r.Get("/api/v1/admin/closures", s.closureList)
		r.Post("/api/v1/admin/closures/preview", s.closurePreview)
		r.Post("/api/v1/admin/closures", s.createClosure)
		r.Get("/api/v1/admin/closures/{closureID}/orders", s.closureOrders)
		r.Post("/api/v1/admin/closures/{closureID}/resume", s.resumeClosure)
		r.Post("/api/v1/admin/closures/{closureID}/orders/{orderID}/contact", s.closureContact)
		r.Post("/api/v1/admin/closures/{closureID}/orders/{orderID}/settle", s.closureSettle)
		r.Get("/api/v1/admin/cashier/handoffs", s.incomingHolds)
		r.Post("/api/v1/admin/cashier/holds/{orderID}/handoff", s.offerHold)
		r.Post("/api/v1/admin/cashier/holds/{orderID}/accept", s.acceptHold)
		r.Post("/api/v1/admin/orders/{orderID}/tender-correction", s.correctTender)
		r.Post("/api/v1/admin/cashier/picks", s.selectCashSeats)
		r.Post("/api/v1/admin/cashier/holds", s.createCashHold)
		r.Get("/api/v1/admin/cashier/holds", s.cashHolds)
		r.Get("/api/v1/admin/cashier/holds/{orderID}", s.cashHold)
		r.Post("/api/v1/admin/cashier/holds/{orderID}/confirm", s.confirmCash)
		r.Post("/api/v1/admin/cashier/holds/{orderID}/release", s.releaseCash)
		r.Get("/api/v1/admin/baths/{bathID}/readiness", s.bathReadiness)
		r.Get("/api/v1/admin/departments/{departmentID}/readiness", s.readiness)
		r.Post("/api/v1/admin/orders/{orderID}/cancellation-review", s.reviewCancellation)
		r.Get("/api/v1/admin/orders", s.adminOrders)
		r.Post("/api/v1/admin/orders/payment-links", s.createPaymentLink)
		r.Post("/api/v1/admin/orders/{orderID}/revoke-link", s.revokePaymentLink)
		r.Post("/api/v1/admin/orders/staff-bookings", s.createStaffBooking)
		r.Post("/api/v1/admin/orders/{orderID}/notes", s.addNote)
		r.Post("/api/v1/admin/orders/{orderID}/reschedule-preview", s.previewMove)
		r.Post("/api/v1/admin/orders/{orderID}/reschedule", s.rescheduleStaffBooking)
		r.Post("/api/v1/admin/orders/{orderID}/cancel", s.cancelStaffBooking)
		r.Post("/api/v1/admin/orders/search", s.searchOrders)
		r.Get("/api/v1/admin/departments/{departmentID}/occupancy", s.occupancy)
		r.Get("/api/v1/admin/orders/{orderID}", func(w http.ResponseWriter, r *http.Request) {
			o, e := s.readOrder(r, true)
			if e != nil {
				platform.Fail(w, e)
				return
			}
			items := []Order{o}
			if e = s.paymentSummaries(r, items); e != nil {
				platform.Fail(w, e)
				return
			}
			platform.JSON(w, 200, items[0])
		})
		r.Get("/api/v1/admin/booking-coverage", s.bookingCoverage)
		r.Post("/api/v1/admin/booking-changes/preview", s.previewChanges)
		r.Post("/api/v1/admin/booking-changes/apply", s.applyChanges)
		r.Get("/api/v1/admin/schedules/{departmentID}", s.adminConfig)
		r.Put("/api/v1/admin/schedules/{departmentID}", s.saveSchedule)
		r.Get("/api/v1/admin/tariffs/{departmentID}", s.adminConfig)
		r.Put("/api/v1/admin/tariffs/{departmentID}", s.saveTariffs)
		r.Post("/api/v1/admin/resource-blocks/preview", s.previewBlocks)
		r.Get("/api/v1/admin/reports/sales", s.salesReport)
		r.Get("/api/v1/admin/reports/refunds", s.refundRegister)
		r.Get("/api/v1/admin/resource-blocks", s.listBlocks)
		r.Post("/api/v1/admin/resource-blocks", s.block)
		r.Post("/api/v1/admin/resource-blocks/release", s.releaseBlockSelection)
		r.Delete("/api/v1/admin/resource-blocks/{blockID}", s.unblock)
		r.Post("/api/v1/admin/resource-blocks/{blockID}/release", s.releaseBlock)
		r.Get("/api/v1/admin/audit", s.auditList)
		r.Get("/api/v1/admin/orders/{orderID}/history", s.orderHistory)
		r.Get("/api/v1/admin/departments/{departmentID}/history", s.departmentHistory)
		r.Get("/api/v1/admin/departments/{departmentID}/booking-policy", s.getPolicy)
		r.Patch("/api/v1/admin/departments/{departmentID}/booking-policy", s.patchPolicy)
		r.Get("/api/v1/admin/departments/{departmentID}/layout", s.resourceList)
		r.Get("/api/v1/admin/departments/{departmentID}/layout/versions", s.layoutVersions)
		r.Get("/api/v1/admin/departments/{departmentID}/layout/versions/{layoutVersion}", s.layoutVersions)
		r.Patch("/api/v1/admin/departments/{departmentID}/layout/draft", s.editLayout)
		r.Post("/api/v1/admin/departments/{departmentID}/layout/publish", s.publishLayout)
		r.Post("/api/v1/admin/departments/{departmentID}/layout/discard", s.discardLayout)
		r.Get("/api/v1/admin/departments/{departmentID}/resources", s.adminResources)
		r.Post("/api/v1/admin/departments/{departmentID}/resources", s.createResource)
		r.Patch("/api/v1/admin/departments/{departmentID}/resources/{resourceID}", s.patchResource)
		r.Post("/api/v1/admin/departments/{departmentID}/schedule-preview", s.previewSchedule)
		r.Post("/api/v1/admin/departments/{departmentID}/tariff-preview", s.previewTariffs)
		r.Patch("/api/v1/admin/resource-blocks/{blockID}", s.patchBlock)

	})
}

func (s *Service) config(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "departmentID")
	key := "booking:config:v7:" + id
	if b, e := s.Redis.Get(r.Context(), key).Bytes(); e == nil {
		var cached Department
		if json.Unmarshal(b, &cached) == nil {
			platform.JSON(w, 200, salesView(cached, time.Now()))
			return
		}
	}
	d, e := department(r.Context(), s.DB, id, false)
	if e != nil {
		platform.Fail(w, e)
		return
	}
	_ = s.Redis.Set(r.Context(), key, bytesJSON(d), 30*time.Second).Err()
	platform.JSON(w, 200, salesView(d, d.ServerTime))
}
func (s *Service) available(w http.ResponseWriter, r *http.Request) {
	d, err := department(r.Context(), s.DB, chi.URLParam(r, "departmentID"), false)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	date, err := time.ParseInLocation("2006-01-02", r.URL.Query().Get("date"), Location)
	if err != nil {
		platform.Fail(w, platform.Bad("date должен иметь формат YYYY-MM-DD"))
		return
	}
	duration, err := durationQuery(r, d)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	now, err := nowDB(r.Context(), s.DB)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	items, err := s.availabilityItems(r.Context(), d, date, duration, now)
	if err != nil {
		platform.Fail(w, err)
		return
	}
	platform.JSON(w, 200, map[string]any{"department_id": d.ID, "date": date.Format("2006-01-02"), "server_time": now, "items": items})
}

func Start(ctx context.Context) error {
	c, e := platform.Load("booking")
	if e != nil {
		return e
	}
	db, e := platform.DB(ctx, c.DatabaseURL)
	if e != nil {
		return fmt.Errorf("database unavailable")
	}
	defer db.Close()
	rc, e := platform.Redis(c.RedisURL)
	if e != nil {
		return e
	}
	defer func() { _ = rc.Close() }()
	s := &Service{DB: db, Redis: rc, Config: c}
	work, stop := context.WithCancel(ctx)
	var wg sync.WaitGroup
	defer func() { stop(); wg.Wait() }()
	wg.Add(6)
	if s.mailEnabled() {
		wg.Add(1)
		go func() { defer wg.Done(); s.runMail(work) }()
	}
	go func() { defer wg.Done(); s.runRefundChecks(work) }()
	go func() { defer wg.Done(); s.runLayouts(work) }()
	go func() { defer wg.Done(); platform.RunPublisher(work, db, c) }()
	go func() { defer wg.Done(); platform.RunConsumer(work, c, "booking.v1", s.HandleEvent) }()
	go func() { defer wg.Done(); s.RunExpiry(work) }()
	go func() { defer wg.Done(); platform.RunReceiptCleanup(work, db, s.PurgeContacts) }()
	r := platform.Router(c, db, rc)
	s.Routes(r)
	return platform.Serve(ctx, c.Addr, r)
}
