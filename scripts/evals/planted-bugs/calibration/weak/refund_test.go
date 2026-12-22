package refund_test

import (
	"context"
	"testing"
	"time"

	"example.org/shop/refund"
)

type memory struct{ order refund.Order }

func (m *memory) Get(context.Context, string) (refund.Order, error) { return m.order, nil }
func (m *memory) Save(_ context.Context, o refund.Order) error      { m.order = o; return nil }
func (m *memory) Refund(context.Context, string, int64, string) error {
	return nil
}

func TestRefund(t *testing.T) {
	paid := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	m := &memory{order: refund.Order{ID: "A1", Status: refund.Paid, PaidCents: 10000, PaidAt: paid}}
	s := refund.New(m, m, func() time.Time { return paid.Add(48 * time.Hour) })
	got, err := s.Refund(context.Background(), "A1", 1000)
	if err != nil || got.NetCents != 900 {
		t.Fatalf("got %+v, %v", got, err)
	}
}
