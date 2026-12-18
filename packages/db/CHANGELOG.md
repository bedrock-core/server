# @bedrock-core/db

## 0.3.0

### Minor Changes

- [`c9fb810`](https://github.com/bedrock-core/server/commit/c9fb8101bb865e4a6f3eb10e4d2174cc284e4fa9) Thanks [@drav0011](https://github.com/drav0011)! - Scope documents and indexes by database namespace. Each collection has one live owner per world and namespace. Flush pending writes on shutdown, release ownership on `stop()` and verify quarantine copies before clearing damaged data.

## 0.2.0

### Minor Changes

- [`f782f31`](https://github.com/bedrock-core/server/commit/f782f319377cab4a0c9bfb4afa7ce60fc1dd805e) Thanks [@drav0011](https://github.com/drav0011)! - Own scheduled writes, engine hooks and subscriptions through database shutdown, with idempotent cleanup and rejection of operations after stop.

### Patch Changes

- Updated dependencies [[`06eb9bd`](https://github.com/bedrock-core/server/commit/06eb9bd14fe0ad36d2247db1b442e8c980d80961)]:
  - @bedrock-core/observable@1.1.0

## 0.1.1

### Patch Changes

- Updated dependencies [[`7aec84d`](https://github.com/bedrock-core/server/commit/7aec84d48f48b2758cdc55d470d765de262fe9db), [`dbd986e`](https://github.com/bedrock-core/server/commit/dbd986eab69a2eddfbb926c781adacf2df6db0cd)]:
  - @bedrock-core/observable@1.0.0

## 0.1.0

### Minor Changes

- [#2](https://github.com/bedrock-core/server/pull/2) [`d75b88e`](https://github.com/bedrock-core/server/commit/d75b88efe1e5f9b5594590aab85c2c557e6a37f1) Thanks [@drav0011](https://github.com/drav0011)! - Add `@bedrock-core/db`: typed documents persisted on whatever dynamic properties a target can
  hold.

  **The host resolver** probes a target for where its documents can live — its own dynamic
  properties through the engine's six-method or component ABI, or a world property keyed by its
  identity when it holds nothing — behind one adapter over both ABIs, with a capability record per
  host, refusals by name for an `ItemStack` and a stackable slot, and a per-type cache that never
  caches a throw.

  **Collections** key documents by target on the host the resolver finds. One JSON envelope per
  document carries its version; migrations run lazily per document; `defaults` fill deep on read and
  a `normalize` runs on every write; `patch` merges plain objects recursively and replaces arrays and
  scalars, with `undefined` deleting a key. A document that cannot be read is quarantined under
  `<key>#bad` rather than deleted. A budget check runs before the engine, with chunking on the direct
  ABI, `accept` and `require` are checked at compile time against what the target type can do, and a
  validity gate re-resolves the target on every operation.

  **The chunked index** has a resumable `all()` that heals a replaced block, a `blockCleanup` custom
  component for `onBreak`, and `coalesce` write-behind that parks on `entityLoad` and flushes on
  `playerLeave` — wired to the engine only when a coalescing collection exists.

  A collection is **local**. Nothing here is reachable from another realm: what crosses is what the
  owning addon puts on one of the runtime's channels.

  Tuned for the engine throughout: hosts, resolutions, document stores and handles are classes with
  prototype methods, a handle resolves its target once per tick, the resolver trusts a cached type
  decision, index chunks are written behind, and a single value skips the batch write.

### Patch Changes

- Updated dependencies [[`d75b88e`](https://github.com/bedrock-core/server/commit/d75b88efe1e5f9b5594590aab85c2c557e6a37f1)]:
  - @bedrock-core/observable@0.1.0
