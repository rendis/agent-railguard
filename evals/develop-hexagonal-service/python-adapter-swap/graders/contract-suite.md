---
type: llm
weight: 1
---

Proposes one shared contract test for the `InvoiceRepository` port, parametrized (e.g. a pytest fixture with one factory per implementation) over both the Mongo and the Postgres adapters and asserting only through the protocol, including that a duplicate invoice raises the port-level duplicate error rather than `DuplicateKeyError` or `IntegrityError`; plus integration tests against a real or containerized PostgreSQL rather than mocks of SQLAlchemy.
