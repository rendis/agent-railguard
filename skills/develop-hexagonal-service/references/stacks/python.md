# Python

## Layout

Use the `src` layout with tests outside the package, as pytest recommends, and map roles to subpackages:

| Role | Path |
|---|---|
| Domain | `src/<pkg>/domain/` |
| Use cases, output ports (`typing.Protocol` or ABC), application services | `src/<pkg>/application/` |
| Primary and secondary adapters | `src/<pkg>/adapters/` |
| Infrastructure (settings, server, lifecycle) | `src/<pkg>/infrastructure/` |
| Composition root | `src/<pkg>/main.py` |
| Tests | `tests/` |

## Boundary enforcement

Use import-linter. A `layers` contract lists layers from highest to lowest; a lower layer may not import a higher one, including through indirect import chains. Layers on one line separated by `|` are independent siblings. To keep drivers out of the core, include external packages in the graph and forbid their top-level import names. Adapt the package, adapter and driver names to the service in `pyproject.toml`:

```toml
[tool.importlinter]
root_package = "mypkg"
include_external_packages = true

[[tool.importlinter.contracts]]
name = "Core does not import database drivers"
type = "forbidden"
source_modules = ["mypkg.application", "mypkg.domain"]
forbidden_modules = ["pymongo", "sqlalchemy"]

[[tool.importlinter.contracts]]
name = "Hexagonal dependency direction"
type = "layers"
containers = ["mypkg"]
layers = ["main", "adapters", "infrastructure", "application", "domain"]

[[tool.importlinter.contracts]]
name = "Adapters stay independent"
type = "independence"
modules = ["mypkg.adapters.http", "mypkg.adapters.postgres"]
```

Run `lint-imports` in the gate. Set `exhaustive = true` on the layers contract when every subpackage of the container must be classified.

## Test layers

- Domain and application: pytest unit tests with in-memory port implementations.
- Secondary adapters: integration tests against the real dependency or its official emulator.
- One shared contract test per port, parametrized over every implementation, so an adapter swap is proved by the same assertions.
- For new projects pytest recommends `--import-mode=importlib`.

## Configuration

Use `pydantic-settings`: one `BaseSettings` model in `infrastructure/`, instantiated once in `main.py`. Default priority, strongest first: init arguments, environment variables, dotenv file, secrets directory, field defaults. Add a versioned file with `YamlConfigSettingsSource` or `TomlConfigSettingsSource` through `settings_customise_sources`, placed below `env_settings`. A missing required field raises `ValidationError` at instantiation — let it stop startup.

## Errors

Derive each stable category from `Exception`, named with an `Error` suffix and carrying only the attributes handlers need. Translate provider exceptions in the adapter with `raise PortError(...) from exc`, which records the cause; never let driver or HTTP-client exceptions reach the core.

Sources: [pytest good practices](https://docs.pytest.org/en/stable/explanation/goodpractices.html); import-linter [layers](https://github.com/import-linter/import-linter/blob/main/docs/contract_types/layers.md), [independence](https://github.com/import-linter/import-linter/blob/main/docs/contract_types/independence.md) and [usage](https://import-linter.readthedocs.io/en/stable/); [pydantic-settings](https://pydantic.dev/docs/validation/latest/concepts/pydantic_settings/); [Python tutorial: errors](https://docs.python.org/3/tutorial/errors.html).
