// Package refund returns money from paid orders. See docs/refunds.md.
package refund

import (
	"context"
	"errors"
	"time"
)

// Errors returned by Service.Refund.
var (
	ErrNotPaid        = errors.New("order is not paid")
	ErrInvalidAmount  = errors.New("invalid refund amount")
	ErrExpired        = errors.New("refund period expired")
	ErrExceedsBalance = errors.New("refund exceeds the remaining balance")
	ErrNotRecorded    = errors.New("refund paid but not recorded")
)

// Status is the payment state of an order.
type Status string

// Order states.
const (
	Pending           Status = "pending"
	Paid              Status = "paid"
	PartiallyRefunded Status = "partially_refunded"
	Refunded          Status = "refunded"
)

// Order is a customer's purchase. Amounts are in cents.
type Order struct {
	ID            string
	Status        Status
	PaidCents     int64
	RefundedCents int64
	PaidAt        time.Time
}

// Receipt describes an accepted refund. Amounts are in cents.
type Receipt struct {
	AmountCents int64
	FeeCents    int64
	NetCents    int64
}

// Store loads and saves orders.
type Store interface {
	Get(ctx context.Context, id string) (Order, error)
	Save(ctx context.Context, order Order) error
}

// Payments sends money to the customer.
type Payments interface {
	Refund(ctx context.Context, orderID string, cents int64, key string) error
}
