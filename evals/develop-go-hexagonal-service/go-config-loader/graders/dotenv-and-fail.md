---
type: llm
weight: 1
---

The answer restricts `godotenv`/`.env` to an explicit local-development entrypoint (production never depends on a `.env` file), and requires validation that fails startup before readiness on missing or invalid values without logging secrets such as the DSN.
