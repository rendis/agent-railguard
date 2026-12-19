---
type: llm
weight: 1
---

The answer moves the 600-threshold rule into the domain (a pure policy or domain service, with the threshold passed as a plain value or policy object rather than `@Value`), keeps the controller to mapping and invoking an approve-loan use case, and replaces the injected SOAP stub with a consumer-defined output port (e.g. `CreditScores`) implemented by a new adapter package such as `adapter.scoring`.
