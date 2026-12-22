# Migrate an existing service to the hexagonal layout

Move a working service without changing what it does. Each milestone changes one kind of thing and closes only when:

- the H0 characterization suite passes with its scenarios and assertions unchanged;
- the project's checks pass without relaxing a threshold, an assertion or a rule;
- an independent read-only review of the diff has no open finding;
- everything left for later is in a debt ledger with the milestone that closes it;
- it has its own commit and a handoff with results, open questions and the ledger changes.

## H0. Safety net and decisions

Build the net with `build-e2e-test-suite` before moving code. Run the real artifact against official emulators or disposable real dependencies. Observe effects on the wire: each outbound call or its absence and, for a message consumer, the Ack or Nack the broker received. Record surprising behavior as it is. Repair broken tests without touching production.

Prove the net: three consecutive passes, and one deliberate mutant per observable outcome that turns it red.

Then ask the user to decide:

- **Toolchain.** Whether to upgrade the runtime and dependencies. A yes happens in H5.
- **Dead code.** Delete, keep with a reason, or open a ticket for each entry, no later than H4.
- **Allowed behavior changes.** Any other change the net detects is a regression.

Run the boundary check in report-only mode. Its violations are the debt that H2 and H3 remove.

## Milestones

| Milestone | Change | Closes when |
| --- | --- | --- |
| H1. Move | Files to the layer where they mostly belong, with `git mv`. Only imports, module declarations, visibility and build paths change. | Each moved file's diff is empty without those lines. |
| H2. Ports | Small consumer-owned ports, one use case per primary entry, explicit composition root. | Status codes and Ack or Nack decisions are the same. |
| H3. Responsibilities | Rules to the domain or application, transport details and mappers to adapters, typed core errors, unit tests where code is now isolable. | The boundary check blocks again with no violation. |
| H4. Infrastructure | Configuration loaded and validated once, shared clients with their current timeouts and settings made explicit. | No dead code entry remains open. |
| H5. Version | Only if H0 decided it: runtime, dependencies, base and pipeline images. | The pipeline's exact build command passes and every reachable vulnerability is fixed or recorded. |
| H6. Quality | The stack's quality checks and idioms. Changing a log format is observable, so ask first. | The checks pass and behavior is the same. |

Finish by reporting each milestone's commit, the observed behavior changes and the decisions still open.
