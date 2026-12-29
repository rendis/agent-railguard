# Go configuration lifecycle

## Choose one mode

- **Assess** uses read-only inspection and existing evidence. During review, keep the checkout fixed.
- **Apply** adds only the requested, reproducible inputs.
- **Repair** restores adopted settings without changing thresholds, product code or tests.

## Check the evidence

Read the project's pins, module roots, CI commands and selected inputs. Compare the
versions, arguments and scopes. Report an absent input as missing and an invalid or
unpinned one as broken. Keep working native commands in place.

`railguard doctor` checks the setup and names the pinned tools it lacks. A ready
configuration can still lack an external service. Use `railguard check --format json` and the
final `railguard verify --format json` to see the overall verdict and the status of
each check. Preserve both a failed check and an unavailable prerequisite if they
occur together. Report any unexecuted steps explicitly.

In write modes, exercise a known violation and a valid example in a disposable
project when changing an analyzer. Verify that a second plan makes no changes.
A setup repair can be complete while a test still exposes a product defect.
Leave the failing result visible for the development workflow.
