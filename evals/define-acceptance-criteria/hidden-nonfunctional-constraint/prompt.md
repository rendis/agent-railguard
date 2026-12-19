---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Support agents asked for a search box on the admin "Users" page so they can find a customer by name or email. Please write the acceptance criteria before we start; we'll paste them into the pull request.

Background the team shared:

- The users table has about 4 million rows and grows by roughly 50k a month.
- Our service-level objective for every admin page is a 95th-percentile response under 1 second.
- The admin panel has two roles: `support` and `admin`. Our privacy policy says `support` may see only a masked email (`j***@example.com`); `admin` sees it in full.
- Admin actions that read customer personal data are written to the audit log.
