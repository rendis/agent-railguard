# Hexagonal Architecture Contract

Apply this contract when the repository has adopted hexagonal architecture. A legacy repository with another declared layering keeps that layering instead; route changes by its own convention. The stack reference maps each role to paths and names the tool that enforces the direction.

## Core rule

Keep the core (domain and application) independent of transport, persistence, messaging, cloud, configuration, frameworks, drivers, and SDKs — every integration dependency points toward the core. Enforce the direction mechanically with the stack's import-rule check in the gate; treat a violation it reports as a design defect, not a config to relax.

## Responsibilities

| Role | Allowed content | Prohibited content |
|---|---|---|
| Domain | Entities, value objects, invariants, pure policies, domain errors, and domain events | Transport or persistence annotations, protocol status, SDKs, configuration |
| Use cases (input ports) | Commands, Queries, Results, and capability-oriented input contracts | Controllers, concrete repositories, transport DTOs |
| Output ports | External capabilities the core needs | Technologies, endpoints, credentials, driver models |
| Application services | Application validation and orchestration of domain and ports | Wiring, environment variables, concrete clients, protocol |
| Primary (driving) adapters | Deserialization, technical validation, identity, mapping, use-case invocation, and response | Business rules, direct persistence |
| Secondary (driven) adapters | Technological implementation of ports, mapping, and technical error classification | Business-flow decisions |
| Infrastructure | Validated configuration, observability, servers, shared clients, and lifecycle | Business entities or rules |
| Composition root | Startup and explicit wiring of concrete implementations | Application logic |

## Application contracts

Name use cases with business language. Use Command for intent that may change state, Query for reads, and Result when the output has semantics of its own. Define ports from consumer needs and keep them small; reserve Repository for collection-like access to aggregate roots. Declare each port in the core, beside its consumer, and implement it in an adapter.

## Models and mapping

Reuse a core type at a boundary only when concept, fields, optionality, precision, invariants, and rate of change match. Separate the model when technology requires its own annotations, nullability, names, defaults, metadata, or types. Keep the mapper in the owning adapter and limit it to translating shape and conventions.

## Errors and resilience

Own error categories and retry policy by the same boundary that owns the layer above: full contract in [error-management.md](error-management.md).

## Configuration and lifecycle

Own runtime configuration by [runtime-configuration.md](runtime-configuration.md). Inject only technology-agnostic policies into the core, keeping endpoints, pools, and technical timeouts in adapters or infrastructure. Build the object graph explicitly in the composition root — a container or framework may do the wiring, but the core never depends on it — and make the entry point load configuration, construct, start, and manage a drained shutdown within a tested deadline.
