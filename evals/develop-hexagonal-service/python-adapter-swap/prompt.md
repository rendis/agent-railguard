---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Our Python 3.12 billing service (src layout: `src/billing/domain`, `src/billing/application`, `src/billing/adapters`, `src/billing/main.py`) stores invoices through `InvoiceRepository`, a `typing.Protocol` in `application/ports.py`, implemented by `adapters/mongo_invoices.py` with `pymongo`. We are moving to PostgreSQL with SQLAlchemy 2.

Two things look off: `application/issue_invoice.py` catches `pymongo.errors.DuplicateKeyError` directly, and `domain/invoice.py` has a `to_mongo()` method.

How should we do the swap so nothing else changes later when we swap again? Give me the plan and what you'd check before calling it done.
