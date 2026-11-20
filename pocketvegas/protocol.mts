import { template } from './contract.mts';
import type { Terms } from './contract.mts';

export class RequestError extends Error {
  readonly status: number;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export const retention = 10 * 60_000;

export function requireThat(test: unknown, status = 400, code = 'invalid_request'): asserts test {
  if (!test) throw new RequestError(status, code);
}

function fields(value: unknown, expected: readonly string[]): asserts value is Record<string, unknown> {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value));
  requireThat(Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key)));
}

function utc(value: unknown): string {
  requireThat(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value));
  const ms = Date.parse(value);
  requireThat(Number.isFinite(ms) && new Date(ms).toISOString() === value);
  return value;
}

export function parseTerms(raw: unknown): Terms {
  fields(raw, ['template', 'owners', 'slots', 'cutoff', 'release']);
  requireThat(raw.template === template);
  requireThat(Array.isArray(raw.owners) && raw.owners.length === 2);
  const [a, b]: unknown[] = raw.owners;
  requireThat(typeof a === 'string' && typeof b === 'string' && a !== b &&
    /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b));
  requireThat(Array.isArray(raw.slots) && raw.slots.length >= 1 && raw.slots.length <= 3);
  const slots = raw.slots.map(utc);
  requireThat(new Set(slots).size === slots.length && slots.every(s => Date.parse(s) % 900_000 === 0));
  const cutoff = utc(raw.cutoff);
  const release = utc(raw.release);
  requireThat(release > cutoff && Date.parse(release) - Date.parse(cutoff) <= retention);
  requireThat(slots.every(slot => slot > release));
  return { template, owners: [a, b], slots, cutoff, release };
}

export function parseSnapshot(raw: unknown, slots: readonly string[]) {
  fields(raw, ['version', 'free', 'validThrough']);
  requireThat(typeof raw.version === 'number' && Number.isSafeInteger(raw.version) && raw.version >= 1);
  requireThat(Array.isArray(raw.free) && raw.free.length <= slots.length);
  const free: unknown[] = raw.free;
  requireThat(new Set(free).size === free.length && free.every(s => typeof s === 'string' && slots.includes(s)));
  const mask = slots.reduce((bits, slot, i) => free.includes(slot) ? bits | (1 << i) : bits, 0);
  return { version: raw.version, mask, validThrough: Date.parse(utc(raw.validThrough)) };
}

// Each bit represents an approved slot, in the order both owners accepted.
export function selectSlot(slots: readonly string[], left: number, right: number): string {
  return slots.find((_, i) => ((left & right) & (1 << i)) !== 0) ?? 'NO_AGREEMENT';
}
