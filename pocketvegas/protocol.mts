import { fingerprint, noAgreement, opaqueId, sides } from './contract.mts';
import type { Candidate, Condition, Decision, Fact, FactValues, Side, Snapshot, Terms } from './contract.mts';

export class RequestError extends Error {
  readonly status: number;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export const retention = 10 * 60_000;
export const meetingHorizon = 90 * 86_400_000;

export function requireThat(test: unknown, status = 400, code = 'invalid_request'): asserts test {
  if (!test) throw new RequestError(status, code);
}

function record(value: unknown): asserts value is Record<string, unknown> {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value));
}

function fields(value: unknown, expected: readonly string[]): asserts value is Record<string, unknown> {
  record(value);
  requireThat(Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key)));
}

function utc(value: unknown): string {
  requireThat(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value));
  const ms = Date.parse(value);
  requireThat(Number.isFinite(ms) && new Date(ms).toISOString() === value);
  return value;
}

function cents(value: unknown): number {
  requireThat(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  return value === 0 ? 0 : value;
}

function parseCandidate(raw: unknown): Candidate {
  record(raw);
  const id = raw.id;
  requireThat(typeof id === 'string' && /^[A-Z][A-Z0-9_]{0,23}$/.test(id) && id !== noAgreement);
  if (Object.hasOwn(raw, 'start')) {
    fields(raw, ['id', 'start']);
    const start = utc(raw.start);
    requireThat(Date.parse(start) % 900_000 === 0);
    return { id, start };
  }
  fields(raw, ['id', 'amountCents']);
  return { id, amountCents: cents(raw.amountCents) };
}

function parseDecision(raw: unknown, release: string): Decision {
  fields(raw, ['candidates', 'facts', 'when']);
  requireThat(Array.isArray(raw.candidates) && raw.candidates.length >= 1 && raw.candidates.length <= 3);
  const candidates = raw.candidates.map(parseCandidate);
  const kind = 'start' in candidates[0]! ? 'meeting' : 'offer';
  requireThat(new Set(candidates.map(c => c.id)).size === candidates.length);
  if (kind === 'meeting') {
    const starts = candidates.map(c => {
      requireThat('start' in c && c.start > release);
      return c.start;
    });
    requireThat(new Set(starts).size === starts.length);
  } else {
    requireThat(candidates.length === 1);
  }

  requireThat(Array.isArray(raw.facts) && raw.facts.length >= 1 && raw.facts.length <= 8);
  const facts = raw.facts.map((value: unknown): Fact => {
    fields(value, ['name', 'owner', 'type']);
    const { name, owner, type } = value;
    requireThat(typeof name === 'string' && /^[a-z][a-zA-Z0-9_]{0,23}$/.test(name));
    requireThat(owner === 'requester' || owner === 'recipient');
    requireThat(type === 'boolean' || type === 'candidateSet' || type === 'usdCents');
    requireThat(type === 'boolean' || (kind === 'meeting' ? type === 'candidateSet' : type === 'usdCents'));
    return { name, owner, type };
  }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const factTypes = new Map(facts.map(f => [f.name, f.type]));
  requireThat(factTypes.size === facts.length);

  let remaining = 32;
  const usedFacts = new Set<string>();
  function condition(value: unknown, depth: number): Condition {
    remaining -= 1;
    requireThat(depth <= 8 && remaining >= 0);
    record(value);
    const op = value.op;
    if (op === 'all') {
      fields(value, ['op', 'args']);
      requireThat(Array.isArray(value.args) && value.args.length >= 1 && value.args.length <= remaining);
      return { op, args: value.args.map((arg: unknown) => condition(arg, depth + 1)) };
    }
    fields(value, ['op', 'fact']);
    const fact = value.fact;
    requireThat(typeof fact === 'string');
    requireThat(op === 'contains' || op === 'gte' || op === 'isTrue');
    const expected = { contains: 'candidateSet', gte: 'usdCents', isTrue: 'boolean' };
    requireThat(factTypes.get(fact) === expected[op]);
    usedFacts.add(fact);
    return { op, fact };
  }
  const when = condition(raw.when, 1);
  requireThat(usedFacts.size === facts.length);
  return { candidates, facts, when };
}

export function parseTerms(raw: unknown): Terms {
  record(raw);
  const hosted = Object.hasOwn(raw, 'processing');
  fields(raw, hosted ? ['owners', 'cutoff', 'release', 'decision', 'processing'] : ['owners', 'cutoff', 'release', 'decision']);
  requireThat(Array.isArray(raw.owners) && raw.owners.length === 2);
  const [a, b]: unknown[] = raw.owners;
  requireThat(typeof a === 'string' && typeof b === 'string' && a !== b &&
    /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b));
  const cutoff = utc(raw.cutoff);
  const release = utc(raw.release);
  requireThat(release > cutoff && Date.parse(release) - Date.parse(cutoff) <= retention);
  const decision = parseDecision(raw.decision, release);
  if (hosted) requireThat(raw.processing === 'openai' && 'start' in decision.candidates[0]!);
  return { owners: [a, b], cutoff, release, decision, ...(hosted ? { processing: 'openai' as const } : {}) };
}

export function parseSnapshot(raw: unknown, decision: Decision, owner: Side): Snapshot {
  fields(raw, ['id', 'replaces', 'validThrough', 'facts']);
  requireThat(typeof raw.id === 'string' && opaqueId.test(raw.id));
  requireThat(raw.replaces === null || (typeof raw.replaces === 'string' &&
    opaqueId.test(raw.replaces) && raw.replaces !== raw.id));
  const validThrough = utc(raw.validThrough);
  const values = raw.facts;
  record(values);
  const allowed = decision.facts.filter(fact => fact.owner === owner);
  const entries = allowed.flatMap<[string, FactValues[string]]>(({ name, type }) => {
    if (!Object.hasOwn(values, name)) return [];
    const value = values[name];
    if (type === 'candidateSet') {
      requireThat(Array.isArray(value) && value.length <= decision.candidates.length);
      const selected = new Set(value);
      const ids = decision.candidates.map(c => c.id).filter(id => selected.has(id));
      requireThat(ids.length === value.length);
      return [[name, ids]];
    }
    if (type === 'boolean') {
      requireThat(typeof value === 'boolean');
      return [[name, value]];
    }
    return [[name, cents(value)]];
  });
  requireThat(Object.keys(values).length === entries.length);
  return { id: raw.id, replaces: raw.replaces, validThrough, facts: Object.fromEntries(entries) };
}

// Candidate order fixes the answer even when multiple choices qualify.
export function evaluate(decision: Decision, facts: ReadonlyMap<string, FactValues[string]>): string {
  function matches(candidate: Candidate, condition: Condition): boolean {
    if (condition.op === 'all') return condition.args.every(arg => matches(candidate, arg));
    const value = facts.get(condition.fact);
    switch (condition.op) {
      case 'contains': return Array.isArray(value) && value.includes(candidate.id);
      case 'gte': return typeof value === 'number' && 'amountCents' in candidate && candidate.amountCents >= value;
      case 'isTrue': return value === true;
    }
  }
  return decision.candidates.find(candidate => matches(candidate, decision.when))?.id ?? noAgreement;
}

export function reviewTerms(raw: unknown) {
  const terms = parseTerms(raw);
  const canonical = JSON.stringify(terms);
  const { decision } = terms;
  const question = 'start' in decision.candidates[0]!
    ? 'Which approved 30-minute design review time works?'
    : 'Does the committed offer meet the approved conditions?';
  const facts = new Map(decision.facts.map(fact => [fact.name, fact]));
  function explain(condition: Condition): string {
    if (condition.op === 'all') return condition.args.map(explain).join(' and ');
    const name = facts.get(condition.fact)!.owner + ' · ' + condition.fact;
    if (condition.op === 'contains') return name + ' confirms the candidate time';
    if (condition.op === 'gte') return 'the committed offer meets or exceeds ' + name;
    return name + ' is true';
  }
  return {
    terms,
    canonical,
    digest: fingerprint(canonical),
    preview: {
      question,
      ...(terms.processing ? { processing: 'OpenAI processes each seat’s approved scheduling facts and the private dialogue.' } : {}),
      owners: Object.fromEntries(sides.map((side, index) => [side, terms.owners[index]])),
      recipients: terms.owners,
      permittedFacts: decision.facts,
      outcomes: [
        ...decision.candidates.map(candidate => ({
          id: candidate.id,
          label: 'start' in candidate ? 'Design review · ' + candidate.start
            : 'Accepted at ' + new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
              .format(candidate.amountCents / 100),
        })),
        { id: noAgreement, label: 'No agreement' },
      ],
      rule: 'Select the first approved choice where ' + explain(decision.when) + '. Missing facts cannot satisfy a condition.',
      cutoff: terms.cutoff,
      release: terms.release,
      withdrawal: 'Before cutoff, either owner can withdraw and the peer will receive No agreement if the round was admitted. Withdrawal ends the withdrawing agent’s access.',
    },
  };
}
