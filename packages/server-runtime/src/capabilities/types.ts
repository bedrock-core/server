import type { ReadonlyObservable } from '@bedrock-core/observable';

/** One process of an addon. A namespace alone is not a worker identity. */
export interface CapabilityPeer { addon: string; incarnation: string }

/** A coordinator incarnation and its locally monotonic leadership term. */
export interface CapabilityAuthority extends CapabilityPeer { term: number }

/** An execution token. Compare the whole token before committing asynchronous effects. */
export interface CapabilityAssignment {
  unit: string;
  coordinator: CapabilityAuthority;
  worker: CapabilityPeer;
  generation: number;
}

/** A compatible implementation available for election in a live addon. */
export interface CapabilityProvider extends CapabilityPeer {
  implementation: string;
  capacity: number;
}

/** Reuse this token to retry a command. Results have a bounded retention window. */
export interface CapabilityCommandId { client: CapabilityPeer; sequence: number }

/** Every library supplies guards for values crossing the pack boundary. */
export type CapabilityGuard<T> = (value: unknown) => value is T;

/** The worker's current authority; invalidated before freeze, replacement or runtime stop. */
export interface CapabilityContext {
  readonly assignment: CapabilityAssignment;
  isActive(): boolean;
  assertActive(): void;
}

/** The caller and sequence of one serialized command. */
export interface CapabilityCommandContext extends CapabilityContext {
  client: CapabilityPeer;
  sequence: number;
}

/** Tick numbers belong to the owning Minecraft runtime. Skipped ticks are explicit. */
export interface CapabilityStep {
  tick: number;
  elapsedTicks: number;
}

/** A scheduler callback may cover more than one Minecraft tick after backpressure. */
export interface CapabilityTickContext extends CapabilityContext, CapabilityStep {}

/** A local unit, constructed without world effects before its assignment is committed. */
export interface CapabilityWorker<Command, Checkpoint, Snapshot, Result> {
  /** Serialized by the runtime. Check authority again after any await, before world effects. */
  command(command: Command, context: CapabilityCommandContext): Result | Promise<Result>;
  /** Synchronous local work only. The scheduler cannot preempt an expensive callback. */
  tick?(context: CapabilityTickContext): void;
  checkpoint(): Checkpoint;
  snapshot(): Snapshot;
  stop(): void;
}

/** Framework bounds; payloads include command, result and checkpoint protocol envelopes. */
export interface CapabilityLimits {
  maxUnits?: number;
  maxPending?: number;
  maxClients?: number;
  historySize?: number;
  maxPayloadBytes?: number;
  publishEveryTicks?: number;
}

/** Declaration of a shared service. Consumers omit implementation and worker. */
export interface CapabilitySpec<Command, Checkpoint, Snapshot, Result> {
  id: string;
  contract: number;
  /** Exact engine/checkpoint compatibility group, independent of the contract major. */
  profile: string;
  implementation?: string;
  /** Quiet period after the compatible provider set changes; default 10 ticks. */
  settleTicks?: number;
  limits?: CapabilityLimits;
  /** Defaults to allowing registered addons. Runs before admission or application effects. */
  authorize?(operation: 'create' | 'close' | 'request', unit: string, client: CapabilityPeer): boolean;
  accept: {
    command: CapabilityGuard<Command>;
    checkpoint: CapabilityGuard<Checkpoint>;
    snapshot: CapabilityGuard<Snapshot>;
    result: CapabilityGuard<Result>;
  };
  worker?(context: CapabilityContext, checkpoint: Checkpoint | undefined): CapabilityWorker<Command, Checkpoint, Snapshot, Result>;
}

/** A locally mirrored publication from the worker selected by the current directory. */
export interface CapabilityView<Snapshot> {
  assignment: CapabilityAssignment;
  paused: boolean;
  snapshot: Snapshot;
}

/** Request routing never retries automatically. A timeout does not cancel remote execution. */
export interface CapabilityRequestOptions {
  id?: CapabilityCommandId;
  timeoutTicks?: number;
}

/** Configurable aggregate tick scheduling for every capability in this runtime. */
export interface CapabilitySchedulerOptions { tickBudgetMs: number }

/** Synchronous dispatch costs; excludes non-tick RPC and other addon code. */
export interface CapabilityMetrics { tick: number; elapsedMs: number; executed: number; deferred: number }

/** The typed handle returned by a capability declaration. */
export interface Capability<Command, Checkpoint, Snapshot, Result> {
  readonly coordinator: ReadonlyObservable<CapabilityAuthority | undefined>;
  readonly providers: ReadonlyObservable<readonly CapabilityProvider[]>;
  readonly assignments: ReadonlyObservable<readonly CapabilityAssignment[]>;
  /** Units from a previous term or an uncertain transfer. They never resume implicitly. */
  readonly recoverable: ReadonlyObservable<readonly CapabilityAssignment[]>;
  readonly status: ReadonlyObservable<'discovering' | 'unavailable' | 'ready' | 'stopped'>;
  readonly failure: ReadonlyObservable<string | undefined>;
  readonly isCoordinator: boolean;
  commandId(): CapabilityCommandId;
  request(unit: string, command: Command, options?: CapabilityRequestOptions): Promise<Result>;
  state(unit: string): ReadonlyObservable<CapabilityView<Snapshot> | undefined>;
  /** Idempotent by unit. All units execute through the elected provider. */
  create(unit: string, checkpoint?: Checkpoint): Promise<CapabilityAssignment>;
  close(unit: string): Promise<void>;
  /** Coordinator-only recovery of a faulted or reserved unit: adoption, explicit rebuild or drop. */
  recover(unit: string, policy: 'adopt' | 'rebuild' | 'drop', checkpoint?: Checkpoint): Promise<CapabilityAssignment | undefined>;
  stop(): void;
}
