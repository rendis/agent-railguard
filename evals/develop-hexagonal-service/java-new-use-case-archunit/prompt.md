---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Spring Boot 3 service, packages `com.acme.loans.domain.model`, `com.acme.loans.domain.service`, `com.acme.loans.application`, `com.acme.loans.adapter.rest`, `com.acme.loans.adapter.persistence`. We need a new "approve loan" endpoint: `POST /loans/{id}/approval`. Approval requires the applicant's credit score from an external scoring SOAP service; loans under 600 are rejected.

A teammate's draft puts the score threshold check in `LoanController` and injects the generated SOAP client stub straight into `LoanApplicationService`, with the threshold read via `@Value("${scoring.min}")` inside the domain service.

Review the draft's design and tell me how it should be structured and guarded.
