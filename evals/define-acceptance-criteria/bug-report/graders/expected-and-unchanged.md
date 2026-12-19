---
type: llm
weight: 1
---

Separates the defect from the expected behavior and writes at least one criterion for the correct behavior (quoted fields containing commas are imported intact, so a 120-row file yields 120 contacts) plus at least one explicit unchanged-behavior or regression criterion for what already works (for example the header row, empty fields, or files the nightly sync job already imports).
