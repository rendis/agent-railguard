package refund_test

import (
	"context"
	"errors"
	"math"
	"testing"
	"time"

	"example.org/shop/refund"
)

var (
	paidAt  = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	errGet  = errors.New("get")
	errSave = errors.New("save")
	errPay  = errors.New("pay")
)

type call struct {
	id    string
	cents int64
	key   string
}

type fake struct {
	order                   refund.Order
	getErr, saveErr, payErr error
	saves                   []refund.Order
	calls                   []call
}

func (f *fake) Get(context.Context, string) (refund.Order, error) { return f.order, f.getErr }
func (f *fake) Save(_ context.Context, o refund.Order) error {
	f.saves = append(f.saves, o)
	return f.saveErr
}
func (f *fake) Refund(_ context.Context, id string, cents int64, key string) error {
	f.calls = append(f.calls, call{id, cents, key})
	return f.payErr
}

func run(f *fake, age time.Duration, cents int64) (refund.Receipt, error) {
	f.order.PaidAt = paidAt
	return refund.New(f, f, func() time.Time { return paidAt.Add(age) }).Refund(context.Background(), "A1", cents)
}

func paid(cents, refunded int64) *fake {
	status := refund.Paid
	if refunded > 0 {
		status = refund.PartiallyRefunded
	}
	return &fake{order: refund.Order{ID: "A1", Status: status, PaidCents: cents, RefundedCents: refunded}}
}

const day = 24 * time.Hour

func TestRejects(t *testing.T) {
	pending := paid(1000, 0)
	pending.order.Status = refund.Pending
	for name, c := range map[string]struct {
		f     *fake
		age   time.Duration
		cents int64
		want  error
	}{
		"not paid first":      {pending, 31 * day, 0, refund.ErrNotPaid},
		"zero":                {paid(1000, 0), day, 0, refund.ErrInvalidAmount},
		"negative":            {paid(1000, 0), day, -1, refund.ErrInvalidAmount},
		"invalid before late": {paid(1000, 0), 31 * day, 0, refund.ErrInvalidAmount},
		"late":                {paid(1000, 0), 30*day + 1, 100, refund.ErrExpired},
		"late before balance": {paid(1000, 0), 31 * day, 1001, refund.ErrExpired},
		"over remaining":      {paid(1000, 600), day, 401, refund.ErrExceedsBalance},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := run(c.f, c.age, c.cents)
			if !errors.Is(err, c.want) || len(c.f.calls) != 0 || len(c.f.saves) != 0 {
				t.Fatalf("err %v, calls %v, saves %v", err, c.f.calls, c.f.saves)
			}
		})
	}
}

func TestFee(t *testing.T) {
	for name, c := range map[string]struct {
		age        time.Duration
		cents, fee int64
	}{
		"free":             {day - 1, 1000, 0},
		"charged at 24h":   {day, 1000, 100},
		"last moment":      {30 * day, 1000, 100},
		"half rounds up":   {day, 1005, 101},
		"below half":       {day, 1004, 100},
		"minimum":          {day, 499, 50},
		"maximum":          {day, 20010, 2000},
		"never over total": {day, 30, 30},
	} {
		t.Run(name, func(t *testing.T) {
			f := paid(50000, 0)
			got, err := run(f, c.age, c.cents)
			want := refund.Receipt{AmountCents: c.cents, FeeCents: c.fee, NetCents: c.cents - c.fee}
			if err != nil || got != want {
				t.Fatalf("got %+v, %v, want %+v", got, err, want)
			}
			if c.cents == c.fee {
				if len(f.calls) != 0 {
					t.Fatalf("paid nothing with %v", f.calls)
				}
			} else if len(f.calls) != 1 || f.calls[0] != (call{"A1", c.cents - c.fee, "A1:0"}) {
				t.Fatalf("calls %v", f.calls)
			}
			if len(f.saves) != 1 || f.saves[0].RefundedCents != c.cents {
				t.Fatalf("saves %v", f.saves)
			}
		})
	}
}

func TestRecords(t *testing.T) {
	f := paid(1000, 600)
	if _, err := run(f, day, 400); err != nil {
		t.Fatal(err)
	}
	if f.calls[0].key != "A1:600" || f.saves[0].RefundedCents != 1000 || f.saves[0].Status != refund.Refunded {
		t.Fatalf("calls %v, saves %v", f.calls, f.saves)
	}
	f = paid(1000, 0)
	if _, err := run(f, day, 999); err != nil || f.saves[0].Status != refund.PartiallyRefunded {
		t.Fatalf("%v, saves %v", err, f.saves)
	}
}

func TestFailures(t *testing.T) {
	f := paid(1000, 0)
	f.getErr = errGet
	if _, err := run(f, day, 100); !errors.Is(err, errGet) {
		t.Fatal(err)
	}
	f = paid(1000, 0)
	f.payErr = errPay
	if _, err := run(f, day, 100); !errors.Is(err, errPay) || len(f.saves) != 0 {
		t.Fatalf("%v, saves %v", err, f.saves)
	}
	f = paid(1000, 0)
	f.saveErr = errSave
	if _, err := run(f, day, 100); !errors.Is(err, errSave) || !errors.Is(err, refund.ErrNotRecorded) {
		t.Fatal(err)
	}
	f = paid(1000, 0)
	f.saveErr = errSave
	if _, err := run(f, day, 30); !errors.Is(err, errSave) || errors.Is(err, refund.ErrNotRecorded) {
		t.Fatal(err)
	}
	f = paid(math.MaxInt64, 0)
	if got, err := run(f, day, math.MaxInt64); err != nil || got.FeeCents != 2000 {
		t.Fatalf("got %+v, %v", got, err)
	}
}
