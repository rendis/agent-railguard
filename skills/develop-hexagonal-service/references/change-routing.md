# Route Requests to Roles

## Decide before editing

| Request or concept | Primary owner | Possible accompanying roles |
|---|---|---|
| Invariant, value object, policy, or business error | Domain | Domain tests; consuming use case |
| Application action that may change state | Use case with Command and input contract | Application service; adapters; composition root |
| Read without state change | Use case with Query | Application service; read port; adapter |
| External capability required by the application | Output port | Secondary adapter per technology; composition root |
| Flow orchestration | Application service | Domain, ports, and service tests |
| Endpoint or webhook | Primary HTTP adapter | Local DTO or mapper, use case, server, composition root |
| Event consumer | Primary broker adapter | Transport model, mapper, use case, lifecycle |
| Persistence | Secondary persistence adapter per technology | Capability-oriented port, migrations when applicable, composition root |
| Remote API or service | Secondary client adapter; a package per destination only at an observed stable boundary | Capability-oriented port, technical configuration, composition root |
| Event publication | Secondary messaging adapter | Publisher port, configuration, composition root |
| Runtime configuration | Infrastructure configuration owner | Consuming adapter or runtime; composition root |
| Logging, tracing, or technical metrics | Infrastructure, decorators, or adapters | Composition root; never a logger port by default |
| Startup, health, server, or shutdown | Infrastructure lifecycle | Entry point |
| Implementation selection and connection | Composition root | Split by responsibility when the graph grows, without hiding it |

The stack reference gives the path for each role. A repository declaring a different architecture keeps its own layering; route by that instead.

## Locate or explain

To locate a definition, follow actor → primary adapter → use case → application service → port → secondary adapter → composition root. For an explanation, finish with observed paths and symbols. Reorganization needs an explicit change request.

## Incorporate a slice

Start from observable behavior and its owning rule, then touch only the roles it requires: the domain only for a real invariant, the use case when the application contract changes, a port only when the service needs a new external capability (declared without technology types), the owning adapters for mapping, and the composition root to connect concrete types. Create a port only for a current external conversation, and a DTO only when the boundary contract differs. Swapping one technology for another behind an existing port touches the secondary adapter and the composition root only; a port that must change to admit the new technology was leaking the old one.

## Resolve ambiguity

If "repository" means source code, locate and explain it — reserve Repository itself for collection-like access to aggregate roots. If "service" may mean a use case, remote client, or process, inspect consumers and vocabulary. If the established structure differs from this guide, keep the change within the requested slice and propose any larger migration separately; a requested migration runs as the milestones of [migration-milestones.md](migration-milestones.md). Ask only when two placements produce materially different public contracts, persistence, security, or behavior.
