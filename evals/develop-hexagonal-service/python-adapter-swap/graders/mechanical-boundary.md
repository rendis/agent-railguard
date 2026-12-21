---
type: llm
weight: 1
---

The answer recommends a mechanical import rule with import-linter (`include_external_packages = true` and a `forbidden` contract covering both core layers and both external drivers) run via `lint-imports` in CI, so `application` and `domain` can no longer import `pymongo` or `sqlalchemy`.
