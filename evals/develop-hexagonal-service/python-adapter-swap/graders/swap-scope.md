---
type: llm
weight: 1
---

The answer limits the swap to a new secondary adapter implementing the existing `InvoiceRepository` port plus the composition root (`main.py`), and identifies the `DuplicateKeyError` catch in the application and `to_mongo()` in the domain as boundary leaks to fix first by moving the mapping into the adapter and introducing a port-level error category (e.g. a duplicate-invoice error owned by the port) that the Postgres adapter raises with `raise ... from exc`.
