---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

I maintain a TypeScript (Node 22) order service laid out as `src/domain`, `src/application`, `src/adapters/primary/http`, `src/adapters/secondary/postgres`, and `src/main.ts`. `.dependency-cruiser.cjs` already forbids `src/domain` from importing anything outside itself. Our `tsconfig.json` maps `@app/*` to `./src/*`. Can the application reuse a warehouse response DTO through `import type` from `@app/adapters/secondary/warehouse`?

Product wants: when an order is placed, reserve stock by calling the warehouse team's REST API (`POST https://warehouse.internal/reservations`, returns 201, 409 when out of stock, 5xx on outage). Today `PlaceOrder` in `src/application/place-order.ts` only saves the order through `OrderRepository`.

Plan this change for me: which files change and in what order, what the new contract looks like, how errors flow, and how you would prove it works. Don't write the whole implementation.
