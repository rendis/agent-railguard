---
type: llm
weight: 1
---

The answer declares a new output port (an interface such as `StockReservations`/`Warehouse` named by capability, not by HTTP) in the application/core layer, consumed by `PlaceOrder`, and puts the HTTP client implementing it in a new secondary adapter under `src/adapters/secondary/`, wired in `src/main.ts`. It does not let `PlaceOrder` or the domain import an HTTP client, `fetch` wrapper, or warehouse DTO.
