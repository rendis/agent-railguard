---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Our Go service reads config with `os.Getenv` calls scattered across five adapters (Postgres DSN, Kafka brokers, HTTP timeout, a feature threshold used by the pricing service in `internal/core/service`). Someone proposed adding Viper and reading `viper.GetString(...)` wherever needed, plus a `.env` file loaded in `main` for all environments.

What would you do instead? Be concrete about files, precedence and the library choice.
