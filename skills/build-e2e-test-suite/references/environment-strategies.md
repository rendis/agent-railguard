# E2E Environment Strategies

## Choose the minimum sufficient environment

Reuse an established E2E harness when it's operational, faithful, and safe for the scope — its presence isn't mandatory, so justify a change when it fails to preserve a boundary or adds unneeded cost. Otherwise apply the first option that preserves every boundary the scenario needs:

1. Start the real service and any required isolated real dependencies with the native runner, a disposable process or a pinned container. Remote resources require authorization, controlled test data and cleanup.
2. If real execution is unavailable, use a provider-supported emulator that implements the required semantics ([cloud-emulators.md](cloud-emulators.md)).
3. Only use a simulation explicitly selected by project configuration and verified against a versioned provider contract. Check the relevant request, response and failure semantics. Record the contract revision and what remains unproved. Never silently switch modes on setup failure.

Every selected environment defines: checkable prerequisites; pinned versions or images; non-secret configuration plus an external secret mechanism; collision-free ports; deterministic seed data; readiness with a deadline; an idempotent command when practical; diagnostic logs; safe, bounded cleanup.

## A missing prerequisite

A missing emulator, component, runtime or container engine is `BLOCKED_SETUP`; a mock or fake of the dependency never takes its place. Make the blocker actionable:

1. Detect exactly what is missing (the component, its version, the runtime it needs, such as Java for some emulators).
2. Consult official documentation for the pinned version and prepare authorized local dependencies with the native toolchain. Preserve existing commands, pins and lockfiles unless a change is in scope.
3. Verify versions and rerun from setup. If installation requires additional privileges, cost or external access, report the missing prerequisite and exact command as `BLOCKED_SETUP`.

## Docker preflight

Before a suite that needs a container engine, check it answers: `docker info` (or the engine's equivalent) under a short deadline. A stopped engine is `BLOCKED_SETUP` with the command that starts it, found before any test runs.

For a non-default engine such as Colima, set the variables for the suite's process only and leave the user's active Docker context and configuration as they are. Testcontainers' Colima guide gives `DOCKER_HOST=unix://${HOME}/.colima/default/docker.sock` (or the active context's endpoint, `docker context inspect --format '{{.Endpoints.docker.Host}}'`) and `TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/var/run/docker.sock`; its alternative, `docker context use colima`, changes the user's context, so it stays the user's choice.

## Persistence

For a database, the default is a disposable real engine of the production kind and major version through Testcontainers (a PostgreSQL container for a PostgreSQL service), with the schema applied by the project's own migrations and readiness checked by a real query (in Go, the `modules/postgres` package of Testcontainers with `postgres.BasicWaitStrategies()`, and an image tag pinned explicitly: the module has no default). A substitute cannot prove SQL dialect, constraints or transactions for another engine.

## Orchestration

Use native runner lifecycle APIs and existing project tasks or Compose topology. Keep assertions in the runner. Avoid introducing framework wrappers.

## Choose Docker from evidence

Compare fidelity, startup, isolation, debugging, CI parity, and maintenance before choosing Docker. Mount only required paths and supply test credentials through the authorized mechanism.

- **Testcontainers:** use framework lifecycle APIs, wait for real readiness, register cleanup. Pin images, expose external dependencies in the harness, and share one container per suite when isolation is preserved.
- **Compose:** separate E2E topology from development topology when data or lifecycle differ. Use unique project names, bounded health checks, and ephemeral volumes unless the case verifies persistence.
- **Emulators/simulators:** document known differences from the real service and limit claims to semantics the emulator implements. Prefer official tools and pinned versions; [cloud-emulators.md](cloud-emulators.md) lists them per cloud.

## No additional infrastructure, and CI

Run the service’s own suite locally and in CI with the same native command, pins and configuration. CI must work from a clean checkout without Railguard or sibling checkouts. Capture diagnostics even when setup fails.

## Full-stack profile

For cross-service wiring risks, an optional local ecosystem run may add sibling services. Read each project's own setup, commands and pinned versions. Record revisions and topology, isolate data, check readiness and clean up only resources this run owns. Report this result separately from the service suite. A blocked required journey stays `BLOCKED_SETUP` even if the service suite passes.
