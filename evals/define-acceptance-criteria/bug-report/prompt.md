---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Bug report from support:

> Customers who import contacts from a CSV say some contacts are missing afterwards. One customer sent a file with 120 rows and only 117 were imported. No error was shown. The three missing rows all have a company name like "Smith, Jones & Partners" in quotes.

The importer reads the file line by line and splits each line on commas. It is called from the web upload form and from the nightly sync job, which imports files that already work today, including ones with empty fields and a header row.

Before we fix it, write the acceptance criteria for the fix so QA and the developer agree on what "fixed" means.
