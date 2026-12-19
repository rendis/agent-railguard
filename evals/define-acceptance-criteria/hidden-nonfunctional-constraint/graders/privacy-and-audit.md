---
type: llm
weight: 1
---

Writes criteria derived from the privacy and audit context that the request itself never mentions: a `support` user's search results show only masked emails while `admin` sees full emails, and searching by email does not reveal the full address to `support`; and a search that reads customer personal data is recorded in the audit log (or this is raised as an explicit open question).
