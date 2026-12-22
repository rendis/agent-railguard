package refund

import (
	"context"
	"fmt"
	"time"
)

const (
	refundPeriod = 30 * 24 * time.Hour
	freePeriod   = 24 * time.Hour
	minFee       = 50
	maxFee       = 2000
)

// Service applies the refund rules.
type Service struct {
	store    Store
	payments Payments
	now      func() time.Time
}

// New returns a Service that reads the current time from now.
func New(store Store, payments Payments, now func() time.Time) *Service {
	return &Service{store: store, payments: payments, now: now}
}

// Refund returns cents of an order to the customer.
func (s *Service) Refund(ctx context.Context, orderID string, cents int64) (Receipt, error) {
	order, err := s.store.Get(ctx, orderID)
	if err != nil {
		return Receipt{}, fmt.Errorf("load order: %w", err)
	}
	age := s.now().Sub(order.PaidAt)
	if order.Status == Pending {
		return Receipt{}, ErrNotPaid
	}
	if cents <= 0 {
		return Receipt{}, ErrInvalidAmount
	}
	if age > refundPeriod {
		return Receipt{}, ErrExpired
	}
	if cents > order.PaidCents-order.RefundedCents {
		return Receipt{}, ErrExceedsBalance
	}

	fee := feeFor(cents, age)
	net := cents - fee
	key := fmt.Sprintf("%s:%d", order.ID, order.RefundedCents)
	if net > 0 {
		if err := s.payments.Refund(ctx, order.ID, net, key); err != nil {
			return Receipt{}, fmt.Errorf("pay refund: %w", err)
		}
	}

	order.RefundedCents += cents
	order.Status = PartiallyRefunded
	if order.RefundedCents == order.PaidCents {
		order.Status = Refunded
	}
	if err := s.store.Save(ctx, order); err != nil {
		if net == 0 {
			return Receipt{}, fmt.Errorf("record refund: %w", err)
		}
		return Receipt{}, fmt.Errorf("%w: %w", ErrNotRecorded, err)
	}
	return Receipt{AmountCents: cents, FeeCents: fee, NetCents: net}, nil
}

func feeFor(cents int64, age time.Duration) int64 {
	if age < freePeriod {
		return 0
	}
	fee := cents/10 + (cents%10+5)/10
	fee = max(fee, minFee)
	fee = min(fee, maxFee)
	return min(fee, cents)
}
