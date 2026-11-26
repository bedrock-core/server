/** Test-only workload and ownership protocol for the capability feasibility probes. */
import { compareVersions } from '@capability-probe/version';
export const CONTROLLER = 'cap_probe_controller';
export const WORKERS = ['cap_probe_a', 'cap_probe_b', 'cap_probe_c'] as const;
export const METHOD = 'cap:probe';
export const OFFERS_KEY = 'capability:offers';

export interface Offer {
  id: string;
  contract: number;
  implementation: string;
  engine: string;
}

export interface Assignment {
  coordinator: string;
  term: string;
  generation: number;
  worker: string;
}

export interface Command {
  sender: string;
  sequence: number;
  step: number;
  amount: number;
}

export interface Checkpoint {
  step: number;
  value: number;
  applied: string[];
  pending: Command[];
}

export interface WorkInterval {
  worker: string;
  tick: number;
  start: number;
  end: number;
  checksum: number;
}

/** The fixture controls both ends; individual probes validate the fields under measurement. */
export function fixtureValue<T>(value: unknown): T {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Single trusted fixture wire boundary.
  return value as T;
}

export function sameAssignment(a: Assignment, b: Assignment): boolean {
  return a.coordinator === b.coordinator && a.term === b.term
    && a.generation === b.generation && a.worker === b.worker;
}

export function elect(offers: { worker: string; offers: Offer[] }[], id: string, contract: number, engine = 'probe-v1'): string | undefined {
  return offers.flatMap(row => row.offers
    .filter(offer => offer.id === id && offer.contract === contract && offer.engine === engine)
    .map(offer => ({ worker: row.worker, version: offer.implementation })))
    .sort((a, b) => compareVersions(b.version, a.version) || (a.worker < b.worker ? -1 : a.worker > b.worker ? 1 : 0))[0]?.worker;
}

export function checksum(value: unknown): number {
  const text = JSON.stringify(value) ?? 'undefined';
  let hash = 0;

  for (let i = 0; i < text.length; i++) { hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0; }

  return hash;
}

export { compute } from './workload';
