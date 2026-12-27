# @bedrock-core/server

## 0.6.1

### Patch Changes

- [#22](https://github.com/bedrock-core/server/pull/22) [`d698c31`](https://github.com/bedrock-core/server/commit/d698c31ad37f0de9ce668bc45338afa45f5fd378) Thanks [@drav0011](https://github.com/drav0011)! - Fixed addons with several packs in one package: importing another pack's public API by the package name now gives a client for that pack. Before, its source was bundled into the importing pack, which then never heard its events or shared its state.
- Updated dependencies [[`d698c31`](https://github.com/bedrock-core/server/commit/d698c31ad37f0de9ce668bc45338afa45f5fd378)]:
  - @bedrock-core/server-plugin@0.2.1
  - @bedrock-core/server-runtime@0.6.1

## 0.6.0

### Minor Changes

- [#19](https://github.com/bedrock-core/server/pull/19) [`e9c3850`](https://github.com/bedrock-core/server/commit/e9c3850a47873b87a7908b47f991b55aca86b704) Thanks [@drav0011](https://github.com/drav0011)! - Support native loot table paths in scripted loot entries. Resolve pools from the active Bedrock loot table registry and evaluate supported conditions and functions with the original event context, including player kills, tool filters and Looting. Nested table references use the same context and the compiled rolls are cached. Unsupported reflected loot nodes report an error. Publish contextual table references as compatible owned table IDs and advertise a newer shared loot worker so mixed runtime versions elect the implementation that supports them.

### Patch Changes

- Updated dependencies [[`e9c3850`](https://github.com/bedrock-core/server/commit/e9c3850a47873b87a7908b47f991b55aca86b704)]:
  - @bedrock-core/server-runtime@0.6.0
  - @bedrock-core/server-plugin@0.2.0

## 0.5.0

### Minor Changes

- [`c9fb810`](https://github.com/bedrock-core/server/commit/c9fb8101bb865e4a6f3eb10e4d2174cc284e4fa9) Thanks [@drav0011](https://github.com/drav0011)! - `@bedrock-core/server` includes the runtime and the Builder plugin. Import runtime APIs from `@bedrock-core/server` and `server()` from `@bedrock-core/server/plugin` to generate typed addon clients and compile extended loot. The standalone `@bedrock-core/server-runtime` and `@bedrock-core/server-plugin` packages remain available. Resolve translations through `@bedrock-core/i18n`. Public API declarations retain their module exports across installations, and native method bindings preserve the original receiver without retaining it through a cache entry.
  
  Install and import addon API clients independently of pack requirements. Declare only required packs in manifest dependencies. Optional integrations can observe the provider's state and handle unavailable calls.
  
  Apply player and pet kill conditions separately and evaluate Looting bonuses with the event's random source.

### Patch Changes

- Updated dependencies [[`c9fb810`](https://github.com/bedrock-core/server/commit/c9fb8101bb865e4a6f3eb10e4d2174cc284e4fa9)]:
  - @bedrock-core/server-runtime@0.5.0
  - @bedrock-core/server-plugin@0.1.1

## 0.4.0

### Minor Changes

- f3b7206: Add typed loot tables, reusable predicates and item modifiers. Target mob deaths, living drops, spawn equipment and player mining by type or component. Share rules across addons and migrate compatible item data when a loot function replaces a stack.

  Compare entity component values, declared properties and custom names. Use `alternatives` to select the first matching child or `core:group` to combine eligible entries in a weighted roll.
- f3b7206: Add shared capability declarations with compatible coordinator election, optional unit workers,
  cooperative checkpoint transfer, explicit recovery policies and bounded commands/publication.
  Expose transport incarnations in discovery and share a soft tick budget across local capabilities.

### Patch Changes

- Updated dependencies [f3b7206]
- Updated dependencies [f3b7206]
- Updated dependencies [f3b7206]
- Updated dependencies [f3b7206]
  - @bedrock-core/server-runtime@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [[`8d1bed2`](https://github.com/bedrock-core/server/commit/8d1bed2f27e9c4fd227443ca5a2a46fd5b009eaf), [`0ffc2b9`](https://github.com/bedrock-core/server/commit/0ffc2b919d795fd0d164758f0a5abbffa7283be5), [`8d1bed2`](https://github.com/bedrock-core/server/commit/8d1bed2f27e9c4fd227443ca5a2a46fd5b009eaf), [`8d1bed2`](https://github.com/bedrock-core/server/commit/8d1bed2f27e9c4fd227443ca5a2a46fd5b009eaf), [`8d1bed2`](https://github.com/bedrock-core/server/commit/8d1bed2f27e9c4fd227443ca5a2a46fd5b009eaf), [`8d1bed2`](https://github.com/bedrock-core/server/commit/8d1bed2f27e9c4fd227443ca5a2a46fd5b009eaf), [`8d1bed2`](https://github.com/bedrock-core/server/commit/8d1bed2f27e9c4fd227443ca5a2a46fd5b009eaf), [`0ffc2b9`](https://github.com/bedrock-core/server/commit/0ffc2b919d795fd0d164758f0a5abbffa7283be5), [`0ffc2b9`](https://github.com/bedrock-core/server/commit/0ffc2b919d795fd0d164758f0a5abbffa7283be5), [`0ffc2b9`](https://github.com/bedrock-core/server/commit/0ffc2b919d795fd0d164758f0a5abbffa7283be5), [`0ffc2b9`](https://github.com/bedrock-core/server/commit/0ffc2b919d795fd0d164758f0a5abbffa7283be5), [`0ffc2b9`](https://github.com/bedrock-core/server/commit/0ffc2b919d795fd0d164758f0a5abbffa7283be5)]:
  - @bedrock-core/server-runtime@0.3.0

## 0.2.1

### Patch Changes

- Curates:

  - @bedrock-core/db@0.1.1
  - @bedrock-core/i18n@0.2.0
  - @bedrock-core/observable@1.0.0
  - @bedrock-core/server-runtime@0.2.1
  - @bedrock-core/sync@1.0.0

## 0.2.0

### Patch Changes

- Curates:

  - @bedrock-core/db@0.1.0
  - @bedrock-core/i18n@0.2.0
  - @bedrock-core/observable@0.1.0
  - @bedrock-core/server-runtime@0.2.0
  - @bedrock-core/sync@0.2.0

## 0.1.0

### Minor Changes

- [`b69851f`](https://github.com/bedrock-core/server/commit/b69851fe6ba452c899e2869adec03655c2bb404f) Thanks [@drav0011](https://github.com/drav0011)! - Initial release.

  The meta package: one install that curates matching versions of the server stack. It re-exports the runtime at the root, and the transport at the `/sync` subpath for when you need the bus, discovery, RPC or replicated state directly.

  ```ts
  import { core } from "@bedrock-core/server";

  const config = core.register({
    creator: "bt",
    pack: "gc_shop",
    packName: "My Shop",
    version: "1.0.0",
  });
  ```

  Most addons should depend on this rather than on `@bedrock-core/server-runtime` and `@bedrock-core/sync` separately.

### Patch Changes

- Updated dependencies [[`6b7f519`](https://github.com/bedrock-core/server/commit/6b7f519dc142a305de07516c34814fb972a875cb), [`36322bb`](https://github.com/bedrock-core/server/commit/36322bb53d4da391170686f124b78c4144d49bf9), [`b69851f`](https://github.com/bedrock-core/server/commit/b69851fe6ba452c899e2869adec03655c2bb404f), [`f45e781`](https://github.com/bedrock-core/server/commit/f45e7812d01bf48d0a8e8bece077f2bb44de9f31), [`b69851f`](https://github.com/bedrock-core/server/commit/b69851fe6ba452c899e2869adec03655c2bb404f)]:
  - @bedrock-core/server-runtime@0.1.0
  - @bedrock-core/sync@0.1.0
