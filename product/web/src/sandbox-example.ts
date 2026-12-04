import { exampleRun, type ExampleReceipt } from './example-run.ts';

type ReceiptFieldKey = keyof ExampleReceipt;
const fields: ReadonlyArray<readonly [ReceiptFieldKey, string]> = [
  ['outcome', 'Outcome'],
  ['option', 'Option'],
  ['friend', 'Friend'],
  ['id', 'Request ID'],
  ['proposal', 'Proposal reference'],
];

const turnCount = exampleRun.turns.length;
const receiptStep = turnCount + 1;
const freshStep = receiptStep + 1;

type ViewKey = 'room' | 'receipt' | 'fresh';

class SandboxExample extends HTMLElement {
  private lifecycle: AbortController | null = null;
  private turns: HTMLLIElement[] = [];
  private buttons: HTMLButtonElement[] = [];
  private panels: HTMLElement[] = [];
  private detailElements: HTMLDetailsElement[] = [];
  private reducedMotion: MediaQueryList | null = null;
  private step = 1;
  private hovered = false;
  private focusedInside = false;
  private detailsOpen = false;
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
    this.detailElements = [...this.querySelectorAll<HTMLDetailsElement>('details[data-owner]')];
    this.reducedMotion =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    this.hovered = false;
    this.focusedInside = false;
    this.detailsOpen = false;
    this.step = this.prefersReducedMotion() ? 0 : 1;

    const optEl = this.querySelector<HTMLElement>('[data-option]');
    if (optEl) optEl.textContent = String(exampleRun.receipts.John.option);
    const outEl = this.querySelector<HTMLElement>('[data-outcome]');
    if (outEl) outEl.textContent = exampleRun.receipts.John.outcome;
    const priorEl = this.querySelector<HTMLElement>('[data-prior]');
    if (priorEl) priorEl.textContent = String(exampleRun.priorMessages);

    for (const details of this.detailElements) {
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
        'toggle',
        () => {
          this.detailsOpen = this.detailElements.some((el) => el.open);
          if (this.detailsOpen) this.pauseTimer();
          else this.scheduleNext();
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
            this.show(destinations[view], true);
          }
        },
        events,
      );
    }

    this.addEventListener(
      'mouseenter',
      () => {
        this.hovered = true;
        this.pauseTimer();
      },
      events,
    );
    this.addEventListener(
      'mouseleave',
      () => {
        this.hovered = false;
        this.scheduleNext();
      },
      events,
    );
    this.addEventListener(
      'focusin',
      () => {
        this.focusedInside = true;
        this.pauseTimer();
      },
      events,
    );
    this.addEventListener(
      'focusout',
      (event: FocusEvent) => {
        const next = event.relatedTarget;
        if (next instanceof Node && this.contains(next)) return;
        this.focusedInside = false;
        this.scheduleNext();
      },
      events,
    );

    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) this.pauseTimer();
        else this.scheduleNext();
      },
      events,
    );

    this.reducedMotion?.addEventListener(
      'change',
      () => {
        if (this.prefersReducedMotion()) {
          this.pauseTimer();
          if (this.step > 0 && this.step <= turnCount) {
            this.step = 0;
            this.paint(false);
          }
        } else {
          if (this.step === 0) this.step = 1;
          this.paint(false);
          this.scheduleNext();
        }
      },
      events,
    );

    this.paint(false);
    this.scheduleNext();
  }

  disconnectedCallback(): void {
    this.pauseTimer();
    this.lifecycle?.abort();
  }

  private prefersReducedMotion(): boolean {
    return Boolean(this.reducedMotion?.matches);
  }

  private canAutoAdvance(): boolean {
    return (
      this.isConnected &&
      !this.prefersReducedMotion() &&
      !document.hidden &&
      !this.hovered &&
      !this.focusedInside &&
      !this.detailsOpen
    );
  }

  private pauseTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private holdMsFor(step: number): number {
    if (step === 0) return 3200;
    if (step === 1) return 1800;
    if (step === 2) return 2000;
    if (step === 3) return 2800;
    if (step === turnCount) return 2400;
    if (step === receiptStep) return 4500;
    return 3200;
  }

  private nextStep(step: number): number {
    if (step === 0) return receiptStep;
    if (step >= freshStep) return 1;
    return step + 1;
  }

  private scheduleNext(): void {
    this.pauseTimer();
    if (!this.canAutoAdvance()) return;
    const delay = this.holdMsFor(this.step);
    this.timer = setTimeout(() => {
      if (!this.canAutoAdvance()) return;
      this.show(this.nextStep(this.step), false);
    }, delay);
  }

  private show(step: number, announceUserSelection: boolean): void {
    this.pauseTimer();
    this.step = step;
    this.paint(announceUserSelection);
    this.scheduleNext();
  }

  private paint(announceUserSelection: boolean): void {
    const { step } = this;
    const view: ViewKey = step === freshStep ? 'fresh' : step === receiptStep ? 'receipt' : 'room';
    this.dataset.activeView = view;
    this.dataset.step = String(step);
    for (const button of this.buttons) {
      button.setAttribute('aria-pressed', String(button.dataset.view === view));
    }
    for (const panel of this.panels) {
      panel.hidden = panel.dataset.panel !== view;
      panel.inert = panel.hidden;
    }
    if (view !== 'receipt') {
      for (const details of this.detailElements) {
        details.open = false;
      }
      this.detailsOpen = false;
    }
    this.querySelector('.sandbox-output')?.toggleAttribute('data-released', view === 'receipt');
    for (const [index, turn] of this.turns.entries()) {
      turn.toggleAttribute('data-waiting', step > 0 && index + 1 > step);
      turn.toggleAttribute('data-speaking', index + 1 === step);
    }
    if (announceUserSelection) {
      const statusEl = this.querySelector<HTMLElement>('[data-play-status]');
      if (statusEl) {
        if (view === 'receipt') {
          statusEl.textContent =
            'Room closed. Both connected agents received option ' +
            exampleRun.receipts.John.option +
            ' agreed.';
        } else if (view === 'fresh') {
          statusEl.textContent =
            'New room with the same agents. ' + exampleRun.priorMessages + ' prior messages.';
        } else {
          statusEl.textContent = 'Showing all four replies inside the sandbox.';
        }
      }
    }
  }
}

customElements.define('pv-sandbox-example', SandboxExample);
