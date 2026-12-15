---
"@bedrock-core/db": minor
---

Scope documents and indexes by database namespace. Each collection has one live owner per world and namespace. Flush pending writes on shutdown, release ownership on `stop()` and verify quarantine copies before clearing damaged data.
