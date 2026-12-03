# Watchdog budgets across behavior packs

Distributing identical finite work across three physical behavior packs can avoid watchdog
warnings and hang shutdowns that occur when one pack executes it. Splitting that work into
three callbacks in the same pack does not provide the same headroom within one game tick.
This establishes a reason for optional capability workers independent of CPU parallelism.

The tested callbacks still execute sequentially. While a heavy callback runs, the observer
addon stops progressing too. A worker pool must bound aggregate game-tick work as well as
per-pack work; it does not turn a long blocking computation into responsive simulation.

## Reproduce

```powershell
corepack yarn test:watchdog
corepack yarn test:mc:watchdog
```

Run in the server checkout or capability worktree. The command builds four independent
behavior packs with the installed Builder package, verifies a native bootstrap GameTest and
starts a fresh BDS process for each scenario. It uses the pinned BDS binary cache read-only.
Its server and disposable world are under `.bds/watchdog/`, separate from the capability
GameTest world and user worlds. Port 19150 is used without LAN advertisement.

The suite intentionally triggers watchdog exceptions and server shutdowns. Close other CPU
work before measuring. `--only=hang` selects case names with that prefix after calibration;
`--build-only` builds the fixture without starting BDS. Evidence is under
`.bds/watchdog-evidence/`; `latest.json` records the current run's artifact directory, exact
operation counts, checksums, script hashes, explicit properties and transcript paths.

## Controlled workload

The observer performs no heavy computation. Packs a, b and c each import the same finite,
allocation-free integer kernel. Three independently seeded shards define the total work.
Calibration chooses an iteration count per shard; every layout in a comparison then uses
that exact count and the same seeds. Calibration changes counts between runs, never between
layouts within a run. The host computes expected checksums independently.

| Layout | Scheduled work |
| --- | --- |
| Single | Pack a executes all three shards in one callback |
| Callbacks | Pack a executes three callbacks in the same game tick, one shard each |
| Packs | Packs a, b and c each execute one shard in the same game tick |
| Sliced | Pack a executes the same three shards on three successive game ticks |

Every callback emits start/end timestamps and game ticks. The report rejects wrong checksums,
duplicate work, incorrect pack ownership and wrong execution ticks. All four packs must
acknowledge each plan. Each pack emits a heartbeat every 20 game ticks, including the observer.
The driver records whether BDS exits before the harness requests a stop. A 75-second external
deadline bounds each scenario. No termination event is canceled and no infinite loop is used.

These probes run a synthetic CPU kernel in each pack to measure Bedrock's script timing policy.

## Configuration

Windows x64 BDS **1.26.51.1**, `@minecraft/server` **2.10.0**:

| Property | Value |
| --- | --- |
| `script-watchdog-enable` | `true` |
| `script-watchdog-enable-exception-handling` | `true` |
| `script-watchdog-hang-exception` | `true` |
| `script-watchdog-hang-threshold` | `10000` ms |
| `script-watchdog-spike-threshold` | `100` ms |
| `script-watchdog-slow-threshold` | `10` ms |
| `script-watchdog-enable-shutdown` | `true`, except the named isolation control |

The hang threshold and shutdown setting match the shipped BDS defaults. Slow and spike
warnings are explicitly enabled at these documented values: the current documentation says
those warnings are disabled if their properties are unset. The normal GameTest runner disables
watchdog shutdown; this suite overrides that setting explicitly.

## Observed behavior

Thirteen native scenarios include calibration, three sustained layouts, three spike layouts,
four hang layouts plus the shutdown-disabled control, and a heavier distributed case.
All thirteen scenarios were measured in each of two runs with matching qualitative outcomes.
Expected watchdog exceptions are results, not successful completion of the interrupted work.

| Equal-work comparison | One callback in a | Three callbacks in a | Three physical packs |
| --- | --- | --- | --- |
| Sustained, 220 ticks, approximately 18 ms total work per tick | Slowdown warnings | Slowdown warnings | All work completed; no watchdog warnings |
| One tick, approximately 160 ms total work | Spike warning | Spike warning | All work completed; no watchdog warnings |
| One tick, approximately 11–14 seconds total work | Interrupted at the 10-second hang threshold; watchdog stopped BDS | All shard checksums emitted, but cumulative pack timing still triggered a hang and stopped BDS | All checksums emitted; slow/spike warnings, no hang or shutdown |

The heavy comparisons use 25,961,539 and 26,600,986 iterations per shard respectively. Their
three-pack callbacks took approximately 3.9–5.4 seconds each and all ran on the assigned game
tick. The observer's 20-tick heartbeat gap reached **14.8 seconds**. This is direct evidence of
a stalled game tick despite the absence of a hang shutdown in the distributed layout.

The sliced control also completed without a hang, by advancing game ticks between shards.
It still produced slow/spike warnings and long stalls. Cooperative slicing in one pack is an
alternative when work can span game ticks; these multi-second slices are not an acceptable
simulation tick budget.

With shutdown disabled, the single heavy callback raised `InternalError: interrupted` at
10 seconds. The observer and all three worker packs subsequently emitted heartbeats, including
pack a. This demonstrates interruption of this callback, not permanent termination of its
entire script realm. The observer heartbeat gap was **10.9 seconds**: other addons did not keep
running during the blocked callback.

In the heavier distributed case, each shard alone exceeded 10 seconds. All three packs logged
hang exceptions, no shard emitted a completed checksum and the watchdog stopped BDS. The
transcript ends with `Quit correctly`: this is watchdog-controlled server shutdown, not an
observed native process crash or out-of-memory failure.

## Capability implications

1. **Worker placement can spread per-pack watchdog timing.** It has a demonstrated benefit
   even when it adds no CPU parallelism. Callbacks in one pack retain cumulative pack timing.
   All capabilities and framework work in that physical pack share its timing budget;
   creating more logical workers inside it does not add headroom.
2. **Admission needs two budgets.** Limit each worker's work and total work across every pack
   in the game tick. Keep every non-yielding unit small enough for the slowest supported device.
3. **A callback can partially mutate state before interruption.** There is no completed result
   for the interrupted operation. Checkpoint, command and world-effect ownership still need
   explicit recovery semantics; a surviving heartbeat does not establish solver consistency.
4. **An unhealthy worker can stop the whole server.** Separate realms do not contain watchdog
   shutdown with the normal BDS shutdown setting. Pool membership does not provide isolation
   from that failure.

The results apply to this BDS build, machine and synthetic CPU kernel. Official-client
thresholds, console and mobile performance, and memory isolation need separate measurements.

## Platform references

- [Microsoft Learn: BDS properties](https://learn.microsoft.com/en-us/minecraft/creator/documents/bedrockserver/server-properties?view=minecraft-bedrock-stable)
- [Microsoft Learn: watchdog termination reasons](https://learn.microsoft.com/en-us/minecraft/creator/scriptapi/minecraft/server/watchdogterminatereason?view=minecraft-bedrock-experimental)
- [Bedrock Wiki: script watchdog](https://wiki.bedrock.dev/scripting/script-watchdog) describes per-pack messages; its older default thresholds differ from the pinned BDS build.
