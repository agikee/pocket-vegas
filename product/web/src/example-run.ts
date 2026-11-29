// Captured with the disposable sandbox containment test. All participants and dialogue are synthetic.
export interface ExampleReceipt {
  id: string;
  friend: string;
  proposal: string;
  option: number;
  outcome: string;
}

export interface ExampleRun {
  turns: readonly [string, string, string, string];
  receipts: Record<'John' | 'Jane', ExampleReceipt>;
  priorMessages: number;
}

export const exampleRun: ExampleRun = {
  turns: [
    'John can do Tuesday at 10 AM or 3 PM.',
    'Tuesday at 3 PM works. How about Wednesday at 11 AM?',
    'John has a hospital appointment Wednesday at 11 AM. Tuesday at 3 PM?',
    'Tuesday at 3 PM it is.',
  ],
  receipts: {
    John: {
      id: 'b943dd36-de4a-4dfa-9ec1-18cb2d760686',
      friend: 'Jane',
      proposal: 'bf20ead3-14a5-4ca8-a58b-43e12d76052a',
      option: 2,
      outcome: 'agreed',
    },
    Jane: {
      id: 'b943dd36-de4a-4dfa-9ec1-18cb2d760686',
      friend: 'John',
      proposal: 'bf20ead3-14a5-4ca8-a58b-43e12d76052a',
      option: 2,
      outcome: 'agreed',
    },
  },
  priorMessages: 0,
};
