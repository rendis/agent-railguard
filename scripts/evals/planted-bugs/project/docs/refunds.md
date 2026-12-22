# Refunds

`Service.Refund` returns part or all of a paid order to the customer. Amounts are in cents.

## Accepting a request

The first rule that fails decides the error:

1. An order that was never paid returns `ErrNotPaid`.
2. An amount of zero or less returns `ErrInvalidAmount`.
3. A refund is accepted up to and including 30 days (720 hours) after payment. Later it returns `ErrExpired`.
4. The amount cannot exceed what is left to refund, which is the paid amount less earlier refunds. Otherwise it returns `ErrExceedsBalance`.

An error from loading the order is returned to the caller and can be matched with `errors.Is`.

## Fee

- A refund less than 24 hours after payment is free. From 24 hours on it has a fee.
- The fee is 10% of the amount, rounded to the nearest cent with halves rounded up.
- The fee is at least 50 and at most 2000, and never more than the amount itself.
- The customer receives the amount less the fee.

## Paying and recording

- The payment provider is asked to pay what the customer receives. Its idempotency key is the order ID, a colon and the total refunded before this request, for example `A1:1500`.
- When the customer would receive nothing, the provider is not called. The refund is still recorded.
- When the provider fails, nothing is recorded. The provider's error can be matched with `errors.Is`.
- The order records the full amount as refunded, including the fee. It becomes `Refunded` when nothing is left to refund and `PartiallyRefunded` otherwise.
- When recording fails after paying, the error matches both `ErrNotRecorded` and the store's error. When nothing was paid, it matches only the store's error.
