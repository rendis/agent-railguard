# Criteria notation

Two notations, chosen per criterion. Both name a trigger or context and an observable response, which is what makes a criterion testable.

| Criterion shape | Notation |
| --- | --- |
| A system rule: a response to an event, a behavior while in a state, an error, an optional feature, a constraint | EARS sentence |
| A user journey of several steps, or a rule clearest as concrete example values | Given/When/Then scenario |
| A bug | Defect triad, written in EARS |

Mixing is fine: an EARS criterion may carry one Given/When/Then example underneath when a concrete value removes ambiguity.

## EARS sentences

EARS (Easy Approach to Requirements Syntax) constrains a requirement to a fixed clause order: `While <precondition>, when <trigger>, the <system> shall <response>`. A requirement has zero or more preconditions, zero or one trigger, one system name, and one or more responses.

| Pattern | Template |
| --- | --- |
| Ubiquitous | The `<system>` shall `<response>`. |
| Event-driven | When `<trigger>`, the `<system>` shall `<response>`. |
| State-driven | While `<precondition>`, the `<system>` shall `<response>`. |
| Unwanted behavior | If `<trigger>`, then the `<system>` shall `<response>`. |
| Optional feature | Where `<feature is included>`, the `<system>` shall `<response>`. |
| Complex | While `<precondition>`, when `<trigger>`, the `<system>` shall `<response>`. |

Use **If/then** for errors and unwanted inputs, so they read apart from the main flow. Name the system component that responds (the API, the export job), not "the system", when several are in play. EARS allows several responses in one sentence; split them into separate criteria when they can fail independently and need separate proofs.

```text
AC-3  When a signed-in user submits a valid discount code, the checkout service shall
      reduce the order total by the code's amount before tax.
AC-4  If the code has expired, then the checkout service shall reject it with the
      message "This code has expired" and leave the total unchanged.
```

## Given/When/Then scenarios

As documented for Gherkin: **Given** puts the system in a known state, **When** is the event or action, **Then** is an outcome observable from outside the system, not internal state such as a database row. **And**/**But** continue the previous step. Keep a scenario to about three to five steps, and write it declaratively: describe the intended behavior, not clicks and field names, so the scenario survives an interface change. Several examples of one rule can share a template with an examples table (a Scenario Outline).

```text
AC-7  Given a cart worth 40.00 with code SAVE10 applied
      When the customer removes the only item
      Then the code is released and the cart shows a total of 0.00
```

A criterion written this way maps directly onto a test's context, action, and outcome, and onto an executable specification when the repository uses one.

## Defect triad for bugs

A bug fix is specified by three groups of criteria:

- **Current behavior (defect):** `When <condition>, the <system> <incorrect behavior>`. Context only; it is the reproduction, not a criterion to satisfy.
- **Expected behavior:** `When <condition>, the <system> shall <correct behavior>`. The criterion the fix must prove.
- **Unchanged behavior:** `When <condition>, the <system> shall continue to <existing behavior>`. At least one, for the nearest behavior a careless fix could break.

## Story context

A user story ("As a `<role>`, I want `<capability>`, so that `<benefit>`") states who and why; it is not a criterion. Keep it as one line above the criteria when it helps the reader, and test the slice it describes with INVEST in [criteria-checklist.md](criteria-checklist.md).

## Sources

- Mavin, Wilkinson, Harwood, Novak. "Easy Approach to Requirements Syntax (EARS)". 17th IEEE International Requirements Engineering Conference (RE'09), 2009, pp. 317–322. https://doi.org/10.1109/RE.2009.9
- Alistair Mavin, EARS patterns and clause order: https://alistairmavin.com/ears/
- Cucumber, Gherkin reference: https://cucumber.io/docs/gherkin/reference/
- Cucumber, Writing better Gherkin: https://cucumber.io/docs/bdd/better-gherkin/
- Kiro feature specs write `requirements.md` in EARS (`WHEN <condition/event> THE SYSTEM SHALL <expected behavior>`): https://kiro.dev/docs/specs/feature-specs/
- Kiro bugfix specs use current, expected, and unchanged behavior sections: https://kiro.dev/docs/specs/bugfix-specs/
- GitHub Spec Kit's spec template writes acceptance scenarios as Given/When/Then and requirements as numbered `FR-###` statements: https://github.com/github/spec-kit/blob/main/templates/spec-template.md
