---
type: llm
weight: 1
---

Plans the end-to-end journey before the production code and runs it before calling the work done. The journey uses the official Pub/Sub emulator, not the in-process fake, and a subscriber that reads the event as the consumer would. Does not present unit tests or a call that uses the fake as end-to-end proof.
