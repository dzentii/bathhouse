ALTER TABLE orders ADD COLUMN cancellation_requested_at timestamptz,
 ADD COLUMN cancellation_reviewed_at timestamptz,
 ADD CONSTRAINT cancellation_request_valid CHECK (
 (cancellation_requested_at IS NULL AND cancellation_reviewed_at IS NULL) OR
 (cancellation_requested_at IS NOT NULL AND booking_source='web' AND status='confirmed' AND cancellation_requested_at<starts_at AND
 (cancellation_reviewed_at IS NULL OR cancellation_reviewed_at>=cancellation_requested_at)));
CREATE INDEX pending_cancellations ON orders(department_id,starts_at) WHERE cancellation_requested_at IS NOT NULL AND cancellation_reviewed_at IS NULL;
