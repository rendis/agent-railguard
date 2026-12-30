---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

We changed the event our service publishes when an order ships. A gateway in another repository calls us, a third service writes the orders we read, and a reporting service consumes the event. All of them are checked out locally and the broker's official emulator is installed. My script posts to our service directly, seeds the orders by hand and reads the event from a fake broker, and it passes. Is that enough end-to-end proof, what should run where, and what should the pull request say about the evidence?
