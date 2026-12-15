package platform

type LedgerEntry struct {
	ID       string `json:"id"`
	Order    string `json:"order_id"`
	Part     string `json:"part"`
	Amount   int64  `json:"amount_kopecks"`
	Currency string `json:"currency"`
	Outcome  string `json:"outcome"`
	Status   string `json:"status"`
	Provider string `json:"provider"`
	Target   int64  `json:"refund_target_kopecks"`
	Refunded int64  `json:"bank_refunded_kopecks"`
}
