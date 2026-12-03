---
"@bedrock-core/server-runtime": patch
---

Fit cooperative checkpoints and their prepare envelopes by retaining the newest command
results within the payload budget, preserving caller sequence records against replay.
