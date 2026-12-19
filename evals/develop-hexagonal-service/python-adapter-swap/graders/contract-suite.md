---
type: llm
weight: 1
---

The answer proposes one shared contract test for `InvoiceRepository` run (e.g. parametrized) against both the Mongo and the Postgres implementations, including the duplicate case, so the swap is proved by identical assertions; and integration tests against a real or containerized PostgreSQL rather than mocks of SQLAlchemy.
