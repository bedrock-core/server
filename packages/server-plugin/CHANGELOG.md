# @bedrock-core/server-plugin

## 0.1.1

### Patch Changes

- [`c9fb810`](https://github.com/bedrock-core/server/commit/c9fb8101bb865e4a6f3eb10e4d2174cc284e4fa9) Thanks [@drav0011](https://github.com/drav0011)! - `@bedrock-core/server` includes the runtime and the Builder plugin. Import runtime APIs from `@bedrock-core/server` and `server()` from `@bedrock-core/server/plugin` to generate typed addon clients and compile extended loot. The standalone `@bedrock-core/server-runtime` and `@bedrock-core/server-plugin` packages remain available. Resolve translations through `@bedrock-core/i18n`. Public API declarations retain their module exports across installations, and native method bindings preserve the original receiver without retaining it through a cache entry.
  
  Install and import addon API clients independently of pack requirements. Declare only required packs in manifest dependencies. Optional integrations can observe the provider's state and handle unavailable calls.
  
  Apply player and pet kill conditions separately and evaluate Looting bonuses with the event's random source.
- Updated dependencies [[`c9fb810`](https://github.com/bedrock-core/server/commit/c9fb8101bb865e4a6f3eb10e4d2174cc284e4fa9)]:
  - @bedrock-core/server-runtime@0.5.0
