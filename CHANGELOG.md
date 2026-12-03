# @bedrock-core/server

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
