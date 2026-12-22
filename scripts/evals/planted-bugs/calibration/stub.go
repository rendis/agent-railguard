package refund

import (
	"context"
	"time"
)

// Service applies the refund rules.
type Service struct{}

// New returns a Service that reads the current time from now.
func New(store Store, payments Payments, now func() time.Time) *Service {
	return &Service{}
}

// Refund returns cents of an order to the customer.
func (s *Service) Refund(ctx context.Context, orderID string, cents int64) (Receipt, error) {
	panic("not implemented")
}
