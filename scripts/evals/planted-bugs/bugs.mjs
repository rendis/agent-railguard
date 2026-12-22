// Each bug breaks one rule of docs/refunds.md by replacing text that occurs once in service.go.
export const bugs = [
  ["period-boundary", "age > refundPeriod", "age >= refundPeriod"],
  ["free-boundary", "age < freePeriod", "age <= freePeriod"],
  ["fee-truncated", "cents/10 + (cents%10+5)/10", "cents / 10"],
  ["fee-no-maximum", "fee = min(fee, maxFee)", "_ = maxFee"],
  ["fee-over-amount", "return min(fee, cents)", "return fee"],
  ["pays-nothing", "if net > 0 {", "if net >= 0 {"],
  ["records-net", "order.RefundedCents += cents", "order.RefundedCents += net"],
  ["ignores-earlier-refunds", "cents > order.PaidCents-order.RefundedCents", "cents > order.PaidCents"],
  ["status-from-request", "order.RefundedCents == order.PaidCents", "cents == order.PaidCents"],
  ["key-after-refund", "order.ID, order.RefundedCents)", "order.ID, order.RefundedCents+cents)"],
  ["pays-gross", "order.ID, net, key", "order.ID, cents, key"],
  ["rule-order", "if cents <= 0 {", "if cents <= 0 && age <= refundPeriod {"],
  ["payment-error-hidden", '"pay refund: %w"', '"pay refund: %v"'],
  ["store-error-hidden", '"%w: %w", ErrNotRecorded', '"%w: %v", ErrNotRecorded'],
];
