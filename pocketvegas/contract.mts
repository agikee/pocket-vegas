import { createHash } from 'node:crypto';

export const noAgreement = 'NO_AGREEMENT';
export const opaqueId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const fingerprint = (value: string): string => createHash('sha256').update(value).digest('hex');

export type Side = 'requester' | 'recipient';
export const sides = Object.freeze(['requester', 'recipient'] as const);

export type Candidate = { id: string; start: string } | { id: string; amountCents: number };
export type FactType = 'candidateSet' | 'usdCents' | 'boolean';
export interface Fact {
  name: string;
  owner: Side;
  type: FactType;
}
export type Condition =
  | { op: 'all'; args: Condition[] }
  | { op: 'contains' | 'gte' | 'isTrue'; fact: string };

export interface Decision {
  candidates: Candidate[];
  facts: Fact[];
  when: Condition;
}

export interface Terms {
  processing?: 'openai';
  owners: [string, string];
  cutoff: string;
  release: string;
  decision: Decision;
}

export type FactValues = Record<string, string[] | number | boolean>;
export interface Snapshot {
  id: string;
  replaces: string | null;
  validThrough: string;
  facts: FactValues;
}

export type View = { status: 'pending' } | { answer: string };
