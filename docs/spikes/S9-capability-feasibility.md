# Capability feasibility on Bedrock Dedicated Server

The server has usable primitives for a capability coordinator and coarse delegated work.
Multiple addon runtimes did not execute the measured CPU workload concurrently. A worker pool
must therefore remain optional; installing more addons is not an established way to increase
simulation throughput.

The separate [watchdog comparison](S10-watchdog-budgets.md) establishes per-pack timing
headroom from delegation even without concurrent execution. Watchdog budgets and CPU
throughput are separate constraints.

These native transport and lifecycle measurements use a synthetic counter and
checkpoint workload. The ownership protocol in the fixture is test-only.

## Reproduce

Run from the server checkout or worktree:

```powershell
corepack yarn install --immutable
corepack yarn test:capability-spikes
corepack yarn test:mc:capability-spikes --runs=2
```

`build:capability-spikes` builds without starting BDS. The build uses the installed Builder
package. The BDS version is pinned
by `bds-runner.json`. A worktree can reuse the primary checkout's binary cache, but its server,
world, packs and logs are provisioned under its own `.bds/`.

Four independently bundled behavior packs run the controller and three workers. Each worker
registers a real `Runtime` and declaration. A distinct global sentinel and transport instance
identify each script realm. The GameTests share one batch and execute their asynchronous
scenarios serially so measurements do not overlap.

The first run provisions a clean world database. Repeated runs stop and boot the same database
without the runner's normal database reset, allowing checkpoint continuity to be checked.
The persistence result covers a graceful server restart, not a crash or power failure.

`.bds/capabilities/latest.json` contains exact native test verdicts, measurements, observed BDS
version, bundle hashes and transcript paths. Missing tests, unexpected IDs, duplicate verdict
markers, uncaught script errors or missing measurements fail the command. Restart continuity
is checked independently of the per-run verdicts.

## Coverage

| Concern | Native probe |
| --- | --- |
| Extension contract | Declaration installs once, returns a typed accessor and stops once |
| Physical realms | Controller and three workers have isolated globals and distinct transport instances |
| Compatible election | Contract majors, engine profiles, numeric semver ordering, stable namespace ties, independent capability owners and absent providers |
| Membership | Staggered offers converge; repeated heartbeats do not churn the winner; stopped peer expires |
| Mirrored state | Foreign namespace writes are rejected; a fresh foreign-pack node reconstructs a chunked snapshot |
| Adoption | Values and tombstones copy to the new owner's namespace; repeated adoption preserves the logical result; retired namespace updates remain separate |
| Assignment fencing | Worker, coordinator term and assignment generation distinguish stale commands and delayed replies, including owner identity reuse |
| Cooperative handover | Freeze, checkpoint transfer, pending commands, deduplication state and resumed execution cross real pack boundaries |
| Ordering | Explicit step barrier orders commands; duplicate and past-step commands are rejected |
| Negative controls | Independent namespaces permit two local executors; RPC timeout leaves the remote handler running |
| Restart identity | Reset logical clock under a reused namespace retains old mirrored data; a fresh incarnation identity publishes successfully |
| Durability | Versioned checkpoint round-trips through native world dynamic properties and survives a graceful BDS restart |
| Transport | Unicode checkpoints, RPC latency, command batching, one-update-per-tick state streams and finite overload drainage |
| Scheduling | Equal iteration counts in one callback, three callbacks in one pack and callbacks in three packs; exact execution ticks and wall-clock intervals |
| Teardown | Worker jobs and synthetic simulation sessions are released |

## Measured behavior

Measurements use Windows x64 BDS **1.26.51.1** and `@minecraft/server` **2.10.0**.
All **23 native GameTests passed in each of two runs**, with checkpoint revision continuity
verified across the preserved-world restart.
The CPU experiment uses 240,000 integer-loop iterations per sample, four samples per mode per
run, with warm-up before sampling. Time comes from `Date.now()` at approximately 1 ms
resolution. The workload checksum is verified so a shortened computation cannot appear faster.

| Measurement | Observed behavior |
| --- | --- |
| Cross-pack RPC | Two game ticks per request/reply in the sampled idle workload, approximately 100 ms |
| 48 individual commands versus one explicit batch | Both completed in two ticks; controller wire messages fell from 17 to 4 in the sampled windows |
| Three publishers, 1,000 or 10,000 padding characters per update | All 40 updates per worker arrived at the controller; measured stream latency was one tick |
| Finite overload: twelve 120,000-character updates | Queue peaked at 194 frames and receiver lag reached four ticks; all twelve updates drained |
| Controlled peer stop | Controller removed the stopped node 320 ticks after its stop reply, about 16 seconds at 20 TPS |
| CPU workload across three physical packs | Callback intervals were sequential, with zero measured overlap; mode averages across both runs were approximately 55–60 ms for the same total work |

State streams publish once per game tick, nominally 20 Hz. Measurements are bounded by the
tested payloads, peer count, hardware and BDS build. They are not a maximum supported world
size, sustained overload guarantee or official-client scheduling result. Wire counts include
controller traffic in each measurement window, including any heartbeat in that window.

## Runtime and library responsibilities

The [runtime capability API](../07-capabilities.md) supplies coordination over these primitives.
The feasibility fixture keeps its own test-only ownership protocol so the measurements remain
independent of that API.

1. **Compatible coordination.** The runtime selects one coordinator by contract, exact profile,
   implementation version and addon namespace. Its settle window and retained-inventory survey
   define readiness; the measured startup sample is not a universal addon-loading deadline.
2. **Assignments and incarnations.** Runtime tokens name the coordinator incarnation and term,
   worker incarnation and assignment generation. Libraries check the active context immediately
   before effects. Namespace ownership protects replicated keys; filtering a stale result cannot
   undo a Minecraft world effect that already happened.
3. **Handover and recovery.** Cooperative transfer freezes, drains, checkpoints and prepares the
   replacement worker. Runtime recovery requires an explicit `adopt`, `rebuild` or `drop` policy.
   Adoption needs a reachable old worker. Durable checkpoints, crash recovery and authority under
   divergent membership views remain library concerns; discovery TTL is not consensus.
4. **Commands.** The runtime serializes each unit's commands and retains bounded retry history.
   Libraries define simulation steps, barriers and late-command semantics. An RPC timeout does
   not cancel execution, so a retry uses the same command id and payload. High-frequency steps
   stay local to the assigned worker.
5. **Admission and publication.** Runtime limits bound units, pending requests, clients, history
   and payload bytes. Libraries choose coarse batches and consumer snapshots, rather than
   replicating every solver internal. The local soft tick budget cannot interrupt a callback
   or bound the aggregate work in every physical pack.

## Acceptance boundary

The probes establish that coarse cross-pack commands, version selection, local mirrors,
cooperative checkpoint handover and graceful restart storage are possible with the current
server primitives. They also demonstrate missing production guarantees rather than hiding
them behind successful GameTest verdicts.

Automatic coordinator failover, partition-safe authority, crash recovery, physical addon
removal, real-world commit fencing, long-running overload, low-end devices and the official
Minecraft client remain unverified. The three-offer churn sample does not determine a universal
startup settle window.

## Platform references

- [GameTest registration](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server-gametest/registrationbuilder?view=minecraft-bedrock-experimental)
- [Game loops and timed callbacks](https://learn.microsoft.com/en-us/minecraft/creator/documents/scripting/system-run-guide?view=minecraft-bedrock-stable)
- [Scripting performance](https://learn.microsoft.com/en-us/minecraft/creator/documents/scripting/script-performance?view=minecraft-bedrock-stable)
- [World dynamic properties](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server/world?view=minecraft-bedrock-stable#setdynamicproperty)
- [Bedrock Wiki engine environment](https://wiki.bedrock.dev/scripting/api-environment)
