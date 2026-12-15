# @bedrock-core loot

Builder discovers documents under a scripted behavior pack’s `loot_tables/`. Runtime definitions live under `modifiers/`, `predicates/` and `item_modifiers/`. Other paths are native loot tables. An optional `id` names an owned table for script and cross-addon references. The entity or structure uses its usual native path.

The owner emits the native table. Builder retains native selection and item functions wherever the engine has the original context. Participating entries expose pending work through a generated lore line keyed to the owning table and its content revision. Each native lore setter retains that line. The owner removes it on delivery and applies the pending functions to the selected stack. Script-dependent weighted entries use a deferred roll. Context-independent native item creation in such a roll can delegate to an addon-owned native fragment.

The registry publishes serializable definitions under the manifest namespace. Declare local handlers with `core.register({ manifest, loot: registerLoot(options) })`. A namespaced condition or function runs in the registering addon's realm. A document that names a different addon's handler declares that namespace in its required manifest dependencies. The owner of a referenced predicate or item modifier supplies the dependency for its own nodes. Native stack and tool copies travel through a short-lived inventory in the provider's pack, preserving Bedrock item data. Explicit rolls that cross realms use `rollAsync`. The elected capability runs shared entity and player block-break modifiers once. Entity deaths supply killer, dimension and entity tags, plus a snapshot of the credited player's main-hand stack. Player mining supplies the original permutation, the breaker’s tags and the tool before use. Its event supports additive pools and does not expose the native stacks. Container generation uses native Bedrock tables.

A modifier selects an exact entity or block type or any type with the specified Script API component. Exact and component rules share one priority order. The runtime snapshots requested entity components at the event and captures requested components on the active block before a player breaks it. Only a successful break rolls rewards. An item function reads components from the current stack, including replacements made by earlier functions.

A spawn equipment modifier identifies a mob target, equipment slot and published native gear table. The elected worker leaves occupied slots alone unless the modifier names the existing item to replace. Bedrock rolls directly into the slot, preserving the native stack’s metadata. During initial pack discovery, buffered spawns retain their active component IDs so a rule published by another pack can use the original state. After discovery, events query only the requested components. Loading an existing mob preserves its equipment.

The public API and paired authoring examples are in the [loot guide](https://bedrock-core.drav.dev/docs/server/loot).

## Testing alternatives

Run `yarn test:mc:loot:alternatives` for the two focused GameTests. They also run under `yarn test:mc:loot`. The focused command accepts `--bds-version` or `BC_BDS_VERSION` to select another server build.

The [fixture generator](../packages/test-fixtures/src/loot-alternatives.ts) pairs scripted choices with ordinary Bedrock tables that list the expected winners directly. The tests compare stack contents and sample 10,000 rolls per evaluator for a 3:1 pool. These controls work on releases without native `alternatives`.

For a server that supports native `alternatives`, set `comparisonTarget.nativeFormat` to the supported table format and enable any required experiments in the BDS test world. This adds a third evaluator that rolls the same branches directly in Bedrock. The Builder tests check which pools remain native independently of the server version.
