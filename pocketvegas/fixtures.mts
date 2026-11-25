import type { Decision } from './contract.mts';

export function meeting(slots: ReadonlyArray<{ id: string; start: string }>): Decision {
  return {
    candidates: [...slots],
    facts: [
      { name: 'requesterAvailable', owner: 'requester', type: 'candidateSet' },
      { name: 'recipientAvailable', owner: 'recipient', type: 'candidateSet' },
    ],
    when: { op: 'all', args: [
      { op: 'contains', fact: 'requesterAvailable' },
      { op: 'contains', fact: 'recipientAvailable' },
    ] },
  };
}

export const pianoOffer: Decision = {
  candidates: [{ id: 'ACCEPT', amountCents: 75_000 }],
  facts: [{ name: 'sellerMinimum', owner: 'recipient', type: 'usdCents' }],
  when: { op: 'gte', fact: 'sellerMinimum' },
};
