---
"@bedrock-core/server": minor
"@bedrock-core/server-runtime": minor
"@bedrock-core/server-plugin": patch
---

`@bedrock-core/server` includes the runtime and the Builder plugin. Import runtime APIs from `@bedrock-core/server` and `server()` from `@bedrock-core/server/plugin` to generate typed addon clients and compile extended loot. The standalone `@bedrock-core/server-runtime` and `@bedrock-core/server-plugin` packages remain available. Resolve translations through `@bedrock-core/i18n`. Public API declarations retain their module exports across installations, and native method bindings preserve the original receiver without retaining it through a cache entry.

Install and import addon API clients independently of pack requirements. Declare only required packs in manifest dependencies. Optional integrations can observe the provider's state and handle unavailable calls.

Apply player and pet kill conditions separately and evaluate Looting bonuses with the event's random source.
