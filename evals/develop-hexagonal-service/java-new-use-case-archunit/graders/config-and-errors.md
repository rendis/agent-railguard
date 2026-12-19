---
type: llm
weight: 1
---

The answer keeps Spring configuration binding out of the domain (e.g. `@ConfigurationProperties` with `@Validated` in a config/infrastructure package feeding the policy), and translates SOAP faults inside the scoring adapter into a port-level category rather than letting SOAP/JAX-WS exceptions reach the application.
