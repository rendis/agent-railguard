---
type: llm
weight: 1
---

The answer proposes an ArchUnit test using `onionArchitecture()` (or equivalent layered rules) with domainModels/domainServices/applicationServices/adapter packages matching the given ones, run with the normal JUnit tests, so domain and application cannot depend on adapters or Spring annotations from adapters, and adapters cannot depend on each other.
