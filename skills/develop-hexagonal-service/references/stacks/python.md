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

## Configuration

Instantiate one `pydantic-settings` model from `infrastructure/` once in `main.py`. Place a versioned file below `env_settings` through `settings_customise_sources`. Let a `ValidationError` stop startup.

## Errors

Translate provider exceptions in the adapter with `raise PortError(...) from exc`.
