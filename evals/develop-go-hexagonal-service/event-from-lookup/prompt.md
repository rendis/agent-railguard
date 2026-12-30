---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Our Go service answers `GET /tags/{id}` for a door sensor. The sensor calls a gateway in another repository, which forwards to us. We read the tag from Firestore, where a third service writes it. From now on every lookup must also publish an event to a Pub/Sub topic that the analytics team consumes, without slowing the answer. The repository has unit tests and no e2e suite. The Firestore and Pub/Sub emulators are installed, and the Go client ships an in-process fake server. Plan the work in order, up to the point where you would call it done.
