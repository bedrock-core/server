---
"@bedrock-core/server": minor
"@bedrock-core/server-runtime": minor
"@bedrock-core/server-plugin": patch
---

Use `server()` from `@bedrock-core/server-plugin` to generate typed addon clients and compile extended loot from behavior packs. Resolve translations through `@bedrock-core/i18n`. Public API declarations retain their module exports across installations, and native method bindings preserve the original receiver without retaining it through a cache entry.

Apply player and pet kill conditions separately and evaluate Looting bonuses with the event's random source.
