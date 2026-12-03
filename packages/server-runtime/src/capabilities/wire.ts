import type { CapabilityAssignment, CapabilityAuthority, CapabilityPeer } from './types';

export const METHOD = 'core:capability/2';
export const ROOT = 'core-capabilities/2/';
// Match UTF-16 code units so surrogate pairs also select the Unicode byte counter.
const nonAscii = /[\u0080-\uffff]/;

export function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }

export interface Offer { key: string; implementation: string; capacity: number; provider: boolean }
export interface Directory {
  authority: CapabilityAuthority;
  sequence: number;
  assignments: CapabilityAssignment[];
  recoverable: CapabilityAssignment[];
}

export function peer(value: unknown): value is CapabilityPeer {
  return isRecord(value) && text(value.addon) && text(value.incarnation);
}

export function authority(value: unknown): value is CapabilityAuthority {
  return peer(value) && 'term' in value && positive(value.term);
}

export function assignment(value: unknown): value is CapabilityAssignment {
  return isRecord(value) && text(value.unit) && authority(value.coordinator) && peer(value.worker) && positive(value.generation);
}

export function directory(value: unknown): value is Directory {
  if (!isRecord(value) || !authority(value.authority)) { return false; }

  const owner = value.authority;

  return Number.isSafeInteger(value.sequence)
    && typeof value.sequence === 'number' && value.sequence >= 0
    && Array.isArray(value.assignments) && value.assignments.length <= 1024
    && value.assignments.every(token => assignment(token) && same(token.coordinator, owner) && samePeer(token.worker, owner))
    && Array.isArray(value.recoverable) && value.recoverable.length <= 1024 && value.recoverable.every(assignment);
}

export function offer(value: unknown): value is Offer {
  return isRecord(value) && text(value.key) && text(value.implementation) && typeof value.provider === 'boolean'
    && Number.isSafeInteger(value.capacity) && typeof value.capacity === 'number' && value.capacity >= 0 && value.capacity <= 1024
    && value.provider === (value.capacity > 0);
}

export function text(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 256; }

export function positive(value: unknown): value is number { return Number.isSafeInteger(value) && typeof value === 'number' && value > 0; }

export function same(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }

export function samePeer(a: CapabilityPeer | undefined, b: CapabilityPeer | undefined): boolean {
  return a?.addon === b?.addon && a?.incarnation === b?.incarnation;
}

export function instanceKey(instance: string): string { return `${ROOT}${encodeURIComponent(instance)}/`; }

/** JSON-only transport, with an actual UTF-8 byte bound and no silent undefined/NaN coercion. */
export function copy<T>(value: T, maxBytes: number): T {
  const encoded = JSON.stringify(value, (_key, item: unknown) => {
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol'
      || (typeof item === 'number' && !Number.isFinite(item))) { throw new Error('capability values must be finite JSON'); }

    return item;
  });
  let bytes = 0;

  if (encoded === undefined) { throw new Error('capability values must be JSON'); }

  // UTF-16 length is a lower bound on UTF-8 size and exact for ASCII JSON.
  if (encoded.length > maxBytes) { throw new Error('capability payload exceeds its byte budget'); }

  if (nonAscii.test(encoded)) {
    for (const char of encoded) {
      const code = char.codePointAt(0)!;

      bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;

      if (bytes > maxBytes) { throw new Error('capability payload exceeds its byte budget'); }
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- JSON round-trip preserves the validated wire value.
  return JSON.parse(encoded) as T;
}
