# @bedrock-core/server-plugin

## 0.2.1

### Patch Changes

- [#22](https://github.com/bedrock-core/server/pull/22) [`d698c31`](https://github.com/bedrock-core/server/commit/d698c31ad37f0de9ce668bc45338afa45f5fd378) Thanks [@drav0011](https://github.com/drav0011)! - Fixed addons with several packs in one package: importing another pack's public API by the package name now gives a client for that pack. Before, its source was bundled into the importing pack, which then never heard its events or shared its state.
- Updated dependencies []:
  - @bedrock-core/server-runtime@0.6.1

## 0.2.0

### Minor Changes

- [#19](https://github.com/bedrock-core/server/pull/19) [`e9c3850`](https://github.com/bedrock-core/server/commit/e9c3850a47873b87a7908b47f991b55aca86b704) Thanks [@drav0011](https://github.com/drav0011)! - Support native loot table paths in scripted loot entries. Resolve pools from the active Bedrock loot table registry and evaluate supported conditions and functions with the original event context, including player kills, tool filters and Looting. Nested table references use the same context and the compiled rolls are cached. Unsupported reflected loot nodes report an error. Publish contextual table references as compatible owned table IDs and advertise a newer shared loot worker so mixed runtime versions elect the implementation that supports them.

### Patch Changes

- Updated dependencies [[`e9c3850`](https://github.com/bedrock-core/server/commit/e9c3850a47873b87a7908b47f991b55aca86b704)]:
  - @bedrock-core/server-runtime@0.6.0

## 0.1.1

### Patch Changes

- [`c9fb810`](https://github.com/bedrock-core/server/commit/c9fb8101bb865e4a6f3eb10e4d2174cc284e4fa9) Thanks [@drav0011](https://github.com/drav0011)! - `@bedrock-core/server` includes the runtime and the Builder plugin. Import runtime APIs from `@bedrock-core/server` and `server()` from `@bedrock-core/server/plugin` to generate typed addon clients and compile extended loot. The standalone `@bedrock-core/server-runtime` and `@bedrock-core/server-plugin` packages remain available. Resolve translations through `@bedrock-core/i18n`. Public API declarations retain their module exports across installations, and native method bindings preserve the original receiver without retaining it through a cache entry.
  
  Install and import addon API clients independently of pack requirements. Declare only required packs in manifest dependencies. Optional integrations can observe the provider's state and handle unavailable calls.
  
  Apply player and pet kill conditions separately and evaluate Looting bonuses with the event's random source.
- Updated dependencies [[`c9fb810`](https://github.com/bedrock-core/server/commit/c9fb8101bb865e4a6f3eb10e4d2174cc284e4fa9)]:
  - @bedrock-core/server-runtime@0.5.0
