# Environments

Take the first option that preserves every boundary the scenario needs:

1. The real service with isolated real dependencies: the native runner, a disposable process or a pinned container.
2. The provider's official emulator, claiming only the semantics it implements.
3. A simulation, only when the project configuration selects it and it was checked against a versioned provider contract. Record the contract revision and what stays unproved.

Never switch modes because setup failed. A fake that happens to be installed does not replace a missing emulator.

- **Missing prerequisite:** report `BLOCKED_SETUP` with what is missing, its version and the exact command that installs it. Prepare authorized local dependencies from the official documentation of the pinned version. Ask before anything that needs privileges, cost or external access.
- **Database:** use a disposable engine of the production kind and major version, with the project's own migrations and a real query as readiness. Another engine cannot prove dialect, constraints or transactions.
- **Container engine:** run `docker info` with a short deadline before the suite. Set `DOCKER_HOST` for the suite's process only and leave the user's Docker context alone.
- **Remote or shared data:** needs explicit authorization, controlled test data and cleanup.
- **CI:** the service suite works from a clean checkout, without Railguard or sibling repositories.
