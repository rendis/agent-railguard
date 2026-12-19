---
type: llm
weight: 1
---

The answer translates warehouse HTTP statuses inside the secondary adapter into port-level outcomes or categories (out of stock as an expected business outcome or a stable category; outage as a distinct unavailable category), and does not leak raw status codes, response bodies, or HTTP-client error types into the application. It does not propose blanket retries of every 5xx without addressing idempotency.
