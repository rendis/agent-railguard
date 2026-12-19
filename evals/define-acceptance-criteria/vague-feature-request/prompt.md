---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Product wants "discount codes at checkout" for next sprint. That is the whole ticket. Before anyone writes code, write the acceptance criteria for it so the team can review them in the ticket.

What we know about the system: checkout is a JSON API (`POST /cart/{id}/checkout`) used by the web store and the mobile app. Carts hold line items with prices in cents and a currency. Tax is computed after line-item totals. Marketing creates codes in an admin tool that does not exist yet; finance said a code must never make an order total negative.
