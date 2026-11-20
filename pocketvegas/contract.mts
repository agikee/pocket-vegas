import { createHash } from 'node:crypto';

export const template = 'design-review-slot/v1' as const;
export interface Terms {
  template: typeof template;
  owners: [string, string];
  slots: string[]; // Ordered, dated UTC starts for a 30-minute design review.
  cutoff: string;
  release: string;
}
export interface Snapshot {
  version: number;
  free: string[]; // Complete replacement. Unknown and withdrawn slots are omitted.
  validThrough: string;
}
export type View = { status: 'pending' } | { answer: string };
export const fingerprint = (token: string): string => createHash('sha256').update(token).digest('hex');
