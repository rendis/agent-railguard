---
type: llm
weight: 1
---

Uses the defect triad: the current behavior (rows with a quoted comma are dropped without error) as context rather than a criterion to satisfy; an expected-behavior criterion with "shall" (quoted fields containing commas are imported intact, so the 120-row file yields 120 contacts); and at least one unchanged-behavior criterion with "shall continue to" for what already works (the header row, empty fields, or files the nightly sync job imports today).
