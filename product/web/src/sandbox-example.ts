import { exampleRun, type ExampleReceipt } from './example-run.ts';

type ReceiptFieldKey = keyof ExampleReceipt;
const fields: ReadonlyArray<readonly [ReceiptFieldKey, string]> = [
  ['outcome', 'Outcome'],
  ['option', 'Option'],
  ['friend', 'Friend'],
  ['id', 'Request ID'],
  ['proposal', 'Proposal reference'],
];

const receiptStep = exampleRun.turns.length + 1;
const freshStep = receiptStep + 1;

type ViewKey = 'room' | 'receipt' | 'fresh';

class SandboxExample extends HTMLElement {
  private lifecycle: AbortController | null = null;
  private turns: HTMLLIElement[] = [];
  private buttons: HTMLButtonElement[] = [];
  private panels: HTMLElement[] = [];
  private playButton: HTMLButtonElement | null = null;
  private nextButton: HTMLButtonElement | null = null;
  private step = 0;
  private running = false;
  private paused = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  connectedCallback(): void {
    this.lifecycle = new AbortController();
    const events: AddEventListenerOptions = { signal: this.lifecycle.signal };
    this.turns = [...this.querySelectorAll<HTMLLIElement>('.sandbox-dialogue li')];
    this.turns.forEach((turn, i) => {
      const raw = exampleRun.turns[i];
      const p = turn.querySelector('p');
      if (raw !== undefined && p) {
        const spoken = raw.replace(/(\d) (?=[AP]M\b)/g, '$1\u00a0');
        p.textContent = '“' + spoken + '”';
      }
    });
    this.buttons = [...this.querySelectorAll<HTMLButtonElement>('[data-view]')];
    this.panels = [...this.querySelectorAll<HTMLElement>('[data-panel]')];
    this.playButton = this.querySelector<HTMLButtonElement>('[data-play]');
    this.nextButton = this.querySelector<HTMLButtonElement>('[data-next]');
    this.step = 0;
    this.running = false;
    this.paused = false;

    const optEl = this.querySelector<HTMLElement>('[data-option]');
    if (optEl) optEl.textContent = String(exampleRun.receipts.John.option);
    const outEl = this.querySelector<HTMLElement>('[data-outcome]');
    if (outEl) outEl.textContent = exampleRun.receipts.John.outcome;
    const priorEl = this.querySelector<HTMLElement>('[data-prior]');
    if (priorEl) priorEl.textContent = String(exampleRun.priorMessages);

    for (const details of this.querySelectorAll<HTMLDetailsElement>('details[data-owner]')) {
      const owner = details.dataset.owner;
      if (owner !== 'John' && owner !== 'Jane') continue;
      const receipt = exampleRun.receipts[owner];
      const list = details.querySelector('dl');
      if (list) {
        list.replaceChildren();
        for (const [key, label] of fields) {
          const row = document.createElement('div');
          const name = document.createElement('dt');
          const value = document.createElement('dd');
          name.textContent = label;
          value.textContent = String(receipt[key]);
          row.append(name, value);
          list.append(row);
        }
      }
      details.addEventListener(
        'focusin',
        () => {
          if (this.running) this.show(receiptStep, false, true);
        },
        events,
      );
      details.addEventListener(
        'toggle',
        () => {
          if (details.open && this.running) this.show(receiptStep, false, true);
        },
        events,
      );
    }

    const destinations: Record<ViewKey, number> = {
      room: 0,
      receipt: receiptStep,
      fresh: freshStep,
    };
    for (const button of this.buttons) {
      button.addEventListener(
        'click',
        () => {
          const view = button.dataset.view as ViewKey | undefined;
          if (view && view in destinations) {
            this.show(destinations[view]);
          }
        },
        events,
      );
    }

    this.nextButton?.addEventListener(
      'click',
      () => {
        const leavingReceipts = this.step === receiptStep;
        this.show(this.step === freshStep ? 1 : this.step + 1);
        if (leavingReceipts) {
          const heading = this.querySelector<HTMLElement>('[data-view="fresh"]');
          heading?.focus({ preventScroll: true });
          heading?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        }
      },
      events,
    );

    this.playButton?.addEventListener(
      'click',
      () => {
        if (this.running) this.show(this.step, false, true);
        else if (this.paused) this.show(this.step, true);
        else this.show(this.step === 0 || this.step >= receiptStep ? 1 : this.step, true);
      },
      events,
    );

    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden && this.running) this.show(this.step, false, true);
      },
      events,
    );
    this.paint();
  }

  disconnectedCallback(): void {
    clearTimeout(this.timer);
    this.lifecycle?.abort();
  }

  private show(step: number, play = false, paused = false): void {
    clearTimeout(this.timer);
    this.step = step;
    this.running = play && step < freshStep;
    this.paused = paused;
    this.paint();
    if (this.running) {
      let hold = 3200;
      if (step === 3) hold = 4800;
      if (step === receiptStep) hold = 6500;
      this.timer = setTimeout(() => this.show(step + 1, true), hold);
    }
  }

  private paint(): void {
    const { step, running } = this;
    const view: ViewKey = step === freshStep ? 'fresh' : step === receiptStep ? 'receipt' : 'room';
    for (const button of this.buttons) {
      button.setAttribute('aria-pressed', String(button.dataset.view === view));
    }
    for (const panel of this.panels) {
      panel.hidden = panel.dataset.panel !== view;
      panel.inert = panel.hidden;
    }
    if (view !== 'receipt') {
      for (const details of this.querySelectorAll<HTMLDetailsElement>('details[open]')) {
        details.open = false;
      }
    }
    this.querySelector('.sandbox-output')?.toggleAttribute('data-released', view === 'receipt');
    for (const [index, turn] of this.turns.entries()) {
      turn.toggleAttribute('data-waiting', step > 0 && index + 1 > step);
      turn.toggleAttribute('data-speaking', index + 1 === step);
    }
    this.playButton
      ?.querySelector('use')
      ?.setAttribute('href', running ? '#i-pause' : '#i-play');
    let playLabel = 'Play conversation';
    let nextLabel = 'Step through';
    let status = '';
    if (view === 'room' && step) {
      playLabel = 'Resume';
      nextLabel = step === this.turns.length ? 'Show receipts' : 'Next reply';
      const spoken = this.turns[step - 1]?.innerText.replaceAll('\n', ' ') ?? '';
      status = 'Turn ' + step + ' of ' + this.turns.length + '. ' + spoken;
    } else if (view === 'receipt') {
      playLabel = 'Replay conversation';
      nextLabel = 'Open next room';
      status =
        'Room closed. Both connected agents received option ' +
        exampleRun.receipts.John.option +
        ' agreed.';
    } else if (view === 'fresh') {
      playLabel = 'Replay conversation';
      status = 'New room with the same agents. ' + exampleRun.priorMessages + ' prior messages.';
    }
    if (this.paused) playLabel = 'Resume';
    const playSpan = this.playButton?.querySelector('span');
    if (playSpan) playSpan.textContent = running ? 'Pause' : playLabel;
    const nextSpan = this.nextButton?.querySelector('span');
    if (nextSpan) nextSpan.textContent = nextLabel;
    const statusEl = this.querySelector<HTMLElement>('[data-play-status]');
    if (statusEl) statusEl.textContent = status;
  }
}

customElements.define('pv-sandbox-example', SandboxExample);
