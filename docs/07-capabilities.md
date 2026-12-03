# Runtime capabilities

A capability is a shared service offered by compatible addons. One elected addon owns all
of its execution units and runs the implementation in game. Other addons use the same typed API and read replicated state.
Libraries expose that API through `capability(spec)`, installed by `core.register()`.

Capabilities are exported from `@bedrock-core/server` and `@bedrock-core/server-runtime`.

## Declare a service

```ts
import { capability, core } from '@bedrock-core/server';
import manifest from './manifest.json';

const number = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const { counter } = core.register({
  manifest,
  counter: capability({
    id: 'demo:counter',
    contract: 1,
    profile: 'counter-v1',
    implementation: '1.0.0',
    accept: { command: number, checkpoint: number, snapshot: number, result: number },
    worker: (_context, checkpoint) => {
      let value = checkpoint ?? 0;
      return {
        command: (amount, context) => {
          context.assertActive();
          value += amount;
          return value;
        },
        checkpoint: () => value,
        snapshot: () => value,
        stop: () => {},
      };
    },
  }),
});

async function incrementMachine() {
  if (counter.status.get() !== 'ready') { return; }
  await counter.create('machine-42');
  return counter.request('machine-42', 1);
}
```

A consumer uses the same identity, profile and guards, and omits `implementation` and `worker`.
It receives the same handle without offering an implementation. A provider supplies
a local worker factory. All compatible providers participate in election;
only the winner prepares and executes units.

Each contract/profile is declared once per runtime, including after its handle is stopped.
Restart the runtime to install a fresh incarnation. Declarations are disposed by `Runtime.stop()`;
`core.capabilities.define(spec)` is also available to libraries that manage installation directly.

## Compatibility and readiness

The identity is `id` + positive contract major + exact `profile`. The profile names the engine
and checkpoint encoding that can exchange state. It is independent of implementation version.
Among live providers in that group, the highest implementation semver wins; equal versions
use the lowest addon namespace. Election is scoped to each capability's compatibility group.

`providers` lists compatible implementations, their addon/incarnation and unit capacity. `coordinator` holds the selected addon, incarnation and leadership term.
Both are read-only observables. `status` is `discovering`, `unavailable`, `ready` or `stopped`.
No provider means unavailable; the consumer never elects itself as a fallback.

A candidate waits `settleTicks` (default 10) after the selected candidate changes. It asks discovered
participants, including consumers, for retained directories before publishing a new term, so an incomplete local
snapshot is not treated as an empty service. A lower-ranked provider arriving does not interrupt
an active coordinator. An unreachable participant can delay readiness until discovery removes
it. This is an explicit startup policy, not a universal addon-loading deadline.

## Units and workers

`create(unit, checkpoint?)` routes to the elected provider and is idempotent for an active
unit. Every unit belongs to that provider; admission fails when its limits are reached.
Standby addons do not absorb excess units. The factory allocates an inactive unit; only
publication of its assignment enables commands and ticks.

An assignment contains the unit, elected addon/incarnation/leadership term, executing
addon/incarnation and generation. The elected and executing addon are the same. Compare
the complete token. Restarted addon namespaces use fresh transport incarnations and state keys.

Logical units retain separate state, command queues and checkpoints. They are not an addon
load-balancing API. `close(unit)` freezes/drains and releases a unit without requiring its
application checkpoint to serialize.

The factory must not mutate the world while its context is inactive. `command` receives the
assignment, caller identity/sequence, `isActive()` and `assertActive()`. Check the guard after
any await and immediately before world effects. `tick` is synchronous; asynchronous work belongs
in commands or in library-managed jobs with the same guard. `checkpoint`, `snapshot` and `stop`
are synchronous. Application errors pause the worker; `failure` exposes the local error and the
mirrored view is marked paused when a valid snapshot is available.

## Commands and local reads

`request(unit, command, options?)` routes directly to the currently assigned worker. Requests
execute in arrival order for that unit. The library defines simulation steps, barriers and
late-command semantics inside its command/checkpoint types. Different units do not share a
command queue. A unit does not tick or publish while its commands are draining.

A command id is the caller addon/incarnation plus a monotonic sequence. Use `commandId()` and
pass the same id when explicitly retrying the same payload. No automatic retries occur.
Recent results migrate with cooperative checkpoints. Reusing an id with a different payload
is rejected. After result eviction, the high-water sequence rejects replay instead of applying
it again; the old result is no longer available. Lower out-of-order sequences are rejected.
Rebuilding a unit explicitly starts a new command history.

Checkpoint transfer retains the newest cached results that fit alongside the checkpoint,
caller sequence records and prepare-message metadata. Older results may expire at handover;
their sequence records still reject replay instead of executing the command again.

Timeouts are tick based (80 ticks by default). They stop the caller's wait, not remote execution.
An asynchronous handler that fails or loses its assignment can have partially changed application
state. Its command is not automatically repeated. Library recovery determines what is usable.

`state(unit)` returns a read-only observable of `{ assignment, paused, snapshot }`, or `undefined`
when no current publication exists. Reads use the local mirror and carry replication delay.
Snapshots from retired assignments cannot become the selected unit's state. All four value
categories have library-provided runtime guards; payloads must be finite JSON.

`authorize(operation, unit, client)` can reject `create`, `close` and `request` before effects.
By default, registered addons may call the shared service. Command handlers also receive the
caller identity. These are cooperative protocol checks, not isolation from hostile pack code.

## Recovery

Owner loss, provider withdrawal or a coordinator change pauses affected units. `recoverable`
contains the retained assignment inventory. Creating the same name again requires a recovery
policy. The elected provider calls `recover(unit, policy, checkpoint?)`. The same operation can recover
a faulted unit while its provider remains elected:

| Policy | Behavior |
| --- | --- |
| `adopt` | Requires a reachable old worker to freeze/drain and export a compatible checkpoint, then transfers it with command history |
| `rebuild` | Explicitly constructs replacement application state from the supplied checkpoint or the library's default; old state and command history are discarded |
| `drop` | Explicitly forgets the reserved unit and releases a reachable old worker |

`adopt` is cooperative transfer, not crash recovery from a mirrored snapshot. Checkpoint durability,
loading from `core.db`, reconstructing from blocks/entities and automatically choosing a policy
belong to the library. A library can observe readiness/recovery inventory and apply its policy.
There is no automatic takeover of an unknown execution state.

Discovery and mirrored tokens are not consensus, an exclusive lease or a transaction around
Minecraft world effects. Divergent membership views may disagree temporarily. Filtering a stale
reply cannot undo an effect already applied. Rebuild/drop after an unreachable owner therefore
require a library policy appropriate to its world effects.

## Admission, publication and scheduling

| Option | Default |
| --- | --- |
| `limits.maxUnits` | 32 active/reserved units at the coordinator |
| `limits.maxPending` | 32 combined control/command requests in this declaration |
| `limits.maxClients` | 32 retained caller incarnations per unit |
| `limits.historySize` | 128 recent command results, also constrained by the payload byte budget |
| `limits.maxPayloadBytes` | 32768 UTF-8 bytes, including protocol/checkpoint metadata |
| `limits.publishEveryTicks` | 4 ticks; coalesces local changes into snapshots |
| `core.capabilities.configure({ tickBudgetMs })` | 4 ms shared soft budget for automatic tick tasks in this runtime |

Limits are positive integers up to 1024, except the payload maximum of 262144 bytes. At most
64 contract/profile declarations may be installed in one runtime. Directory admission checks
its byte budget before preparing a worker. A checkpoint needs room for command history as well
as its application data. Exceeding a bound rejects admission instead of silently truncating work.

Tick tasks use round-robin scheduling across capabilities. The scheduler checks elapsed wall time
between tasks and can defer remaining units; it cannot interrupt a callback. Libraries decide
how to handle deferred simulation steps. `core.capabilities.metrics` reports tick-task elapsed
time, executed tasks and deferred tasks. Coordination, RPC handlers and other addon code are
outside this scheduling budget. This is not a watchdog override or a hard runtime-time limit.

## Worker definitions

`defineCapabilityWorker()` validates an implementation's identity and wire guards.
`bindCapabilityWorker()` supplies services owned by the elected addon, such as
Minecraft terrain access. The resulting `worker` factory installs local units;
all their ticks run synchronously inside that addon's runtime.

## Validation

The [feasibility probes](spikes/S9-capability-feasibility.md) measure the underlying transport,
ownership and scheduling primitives. The [watchdog comparisons](spikes/S10-watchdog-budgets.md)
measure per-pack timing separately from aggregate CPU throughput. Both are synthetic fixtures,
independent of the runtime capability acceptance suite below.

```powershell
corepack yarn test:capabilities
corepack yarn test:mc:capabilities
```

The native suite builds a controller and three worker packs through the `capability-runtime`
profile in `packages/test-fixtures`. The packs export to `packages/test-fixtures/build/capability-runtime/`.
BDS uses the `capability-runtime` test instance on port 19152.
`.bds/capability-runtime-evidence/latest.json` records test verdicts, script hashes,
BDS version, evidence markers and transcript path. Missing verdicts or uncaught script errors
fail acceptance. `build:capabilities` builds without launching BDS.

- [Game loops and timed callbacks](https://learn.microsoft.com/en-us/minecraft/creator/documents/scripting/system-run-guide?view=minecraft-bedrock-stable)
- [Bedrock Wiki engine environment](https://wiki.bedrock.dev/scripting/api-environment)
