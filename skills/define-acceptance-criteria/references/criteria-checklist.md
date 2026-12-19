# Criteria checklist

## Slice check (INVEST)

Apply to the request as a whole before drafting. The slice should be:

- **Independent:** deliverable without waiting on another slice in flight.
- **Negotiable:** states the outcome, leaving the design open.
- **Valuable:** someone outside the team can observe the benefit.
- **Estimable:** understood well enough to size; an unknown that blocks sizing is a `Q-n`.
- **Small:** fits one change; a criteria set past roughly a dozen criteria usually hides two slices.
- **Testable:** you could write a test for it. Every criterion below exists to make this one true.

## Coverage prompts

Walk each prompt for the slice. Each yields a criterion, a `Q-n`, or a one-line reason it does not apply.

| Prompt | Ask |
| --- | --- |
| Main flow | What does the actor observe when everything is valid? |
| Boundaries | What happens at the minimum, the maximum, empty, exactly at a limit, one past it? |
| Invalid input | Which inputs are rejected, with what observable response, and what stays unchanged? |
| Dependency failure | What does the actor observe when a store, service, or network call fails or times out? |
| Permissions | Who may do this, and what does everyone else observe? Does the response leak data they may not see? |
| State and concurrency | Which states allow it? What happens on repeat, retry, or two actors at once? Is it idempotent? |
| Existing behavior | Which nearby behavior must stay as it is? |
| Non-functional | Which of performance, capacity, security, privacy, accessibility, compatibility, and observability the context makes material. |

Non-functional constraints hide in context: a documented latency budget, a data volume, a regulated field, a supported client version, an audit requirement. When the context fixes one, write it as a criterion with a threshold and the condition it is measured under, for example: "While the table holds 5 million rows, the search endpoint shall return the first page within 800 ms at the 95th percentile." Leave out constraints the context gives no reason to care about.

## Testability checks

Run on every criterion. A failing check is fixed by rewriting, splitting, or moving the gap to a `Q-n`.

- **Observable:** the response is visible from outside the component: a returned value, a message, a stored record read back through a public path, an emitted event, a measured time. Internal calls and private state are not responses.
- **Singular:** one trigger or state, one behavior. Two responses joined by "and" that can fail independently are two criteria.
- **Unambiguous:** two readers would write the same test. Replace vague words with values or named behaviors: _fast_, _quickly_, _user-friendly_, _intuitive_, _properly_, _correctly_, _gracefully_, _appropriate_, _reasonable_, _secure_, _robust_, _scalable_, _as needed_, _if possible_, _etc._, and a bare _support_ ("supports X" says nothing about what is observed).
- **Bounded:** numbers carry units and a limit; lists are complete or say what decides membership.
- **Consistent:** no two criteria demand different responses to the same trigger and state.
- **Outcome over design:** states what is observed, leaving the implementation free. Name a mechanism only when it is itself the contract (a public API shape, a file format, a protocol).
- **Owned:** a decision the request does not make is a `Q-n` or an `A-n`, never silently decided inside a criterion. Spec Kit marks such gaps inline as `[NEEDS CLARIFICATION: …]`; any visible marker the repository uses works.

## Sources

- Bill Wake, "INVEST in Good Stories, and SMART Tasks" (2003): https://xp123.com/invest-in-good-stories-and-smart-tasks/
- GitHub Spec Kit spec template (clarification markers; success criteria that are measurable and technology-agnostic): https://github.com/github/spec-kit/blob/main/templates/spec-template.md
