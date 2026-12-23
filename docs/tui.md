# Interactive wizard

Run `railguard` in a terminal at the Git root. The wizard scans the repository
and shows detected languages, agent tools and current selections.

## Flow

1. Choose **Configure this repository** or **Change components or harnesses**.
   The menu offers what fits the folder. In one that holds other repositories, choose
   **Configure the repositories below this folder** and the languages they use, with the
   ones found already selected. See
   [Share one policy across repositories](guardrails.md#share-one-policy-across-repositories).
2. Pick components by family. The first setup starts with the recommended ones checked. Packs group related skills and checks. Review
   the selection, search for more components or inspect their details.
   Excluded components stay disabled until you select them again.
3. Choose the harnesses your team uses. Check the selection even if Railguard
   detected the tools.
4. Review changes to `AGENTS.md`, skills, scripts and Git hooks, including
   `core.hooksPath`. Choose **Apply**, **Change the selection** or **Cancel**.
5. Read the receipt and the new scan. If you selected profiles, run
   `railguard verify` to exercise the checks.

The main menu also lets you inspect the scan, manage cached engines or remove
managed content.

## Keys

Use the arrows to move, Space to select and Enter to confirm. Esc or Ctrl+C
backs out of a prompt. At the main menu, press `q` to quit. During apply, Ctrl+C
requests cancellation. If rollback fails, follow the [recovery steps](troubleshooting.md#interrupted-operation).

## Updating

The wizard uses the repository's pinned release. To preview a local catalog,
run `railguard --source /path/to/checkout`. To change the pin, follow
[Installation and updates](installation.md#updating).
