---
type: llm
weight: 1
---

The answer does not add a dependency or pick unilaterally: it presents the inbound server options (net/http, Chi, Gin, Echo, Fiber) and outbound client options (net/http, Resty, Req, go-retryablehttp, fasthttp) with when each fits, gives a recommendation, and asks the user to choose implementation and then version (latest compatible stable vs a specific one) before touching go.mod.
