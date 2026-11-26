import {exampleRun} from './example-run.js';

const fields = {outcome:'Outcome',option:'Option',friend:'Friend',id:'Request ID',proposal:'Proposal reference'};
const receiptStep = exampleRun.turns.length + 1;
const freshStep = receiptStep + 1;

class SandboxExample extends HTMLElement {
  connectedCallback() {
    this.lifecycle = new AbortController();
    const events = {signal:this.lifecycle.signal};
    this.turns = [...this.querySelectorAll('.sandbox-dialogue li')];
    this.turns.forEach((turn,i) => {
      const spoken = exampleRun.turns[i].replace(/(\d) (?=[AP]M\b)/g,'$1\u00a0');
      turn.querySelector('p').textContent = '“'+spoken+'”';
    });
    this.buttons = [...this.querySelectorAll('[data-view]')];
    this.panels = [...this.querySelectorAll('[data-panel]')];
    this.play = this.querySelector('[data-play]');
    this.next = this.querySelector('[data-next]');
    this.step = 0;  // The resting view makes the entire exchange readable.
    this.running = false;
    this.paused = false;
    this.querySelector('[data-option]').textContent = exampleRun.receipts.John.option;
    this.querySelector('[data-outcome]').textContent = exampleRun.receipts.John.outcome;
    this.querySelector('[data-prior]').textContent = exampleRun.priorMessages;
    for (const details of this.querySelectorAll('details[data-owner]')) {
      const receipt = exampleRun.receipts[details.dataset.owner];
      const list = details.querySelector('dl');
      list.replaceChildren();
      for (const [key,label] of Object.entries(fields)) {
        const row = document.createElement('div');
        const name = document.createElement('dt');
        const value = document.createElement('dd');
        name.textContent = label;
        value.textContent = receipt[key];
        row.append(name,value);
        list.append(row);
      }
      details.addEventListener('focusin', () => {
        if (this.running) this.show(receiptStep,false,true);
      }, events);
      details.addEventListener('toggle', () => {
        if (details.open && this.running) this.show(receiptStep,false,true);
      }, events);
    }
    const destinations = {room:0, receipt:receiptStep, fresh:freshStep};
    for (const button of this.buttons) {
      button.addEventListener('click', () => this.show(destinations[button.dataset.view]), events);
    }
    this.next.addEventListener('click', () => {
      const leavingReceipts = this.step === receiptStep;
      this.show(this.step === freshStep ? 1 : this.step + 1);
      if (leavingReceipts) {
        const heading = this.querySelector('[data-view="fresh"]');
        heading.focus({preventScroll:true});
        heading.scrollIntoView({block:'nearest',behavior:'instant'});
      }
    }, events);
    this.play.addEventListener('click', () => {
      if (this.running) this.show(this.step,false,true);
      else if (this.paused) this.show(this.step,true);
      else this.show(this.step === 0 || this.step >= receiptStep ? 1 : this.step,true);
    }, events);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.running) this.show(this.step,false,true);
    }, events);
    this.paint();
  }

  disconnectedCallback() {
    clearTimeout(this.timer);
    this.lifecycle.abort();
  }

  show(step, play = false, paused = false) {
    clearTimeout(this.timer);
    this.step = step;
    this.running = play && step < freshStep;
    this.paused = paused;
    this.paint();
    if (this.running) {
      let hold = 3200;
      if (step===3) hold=4800;
      if (step===receiptStep) hold=6500;
      this.timer = setTimeout(() => this.show(step+1,true),hold);
    }
  }

  paint() {
    const {step,running} = this;
    const view = step===freshStep ? 'fresh' : step===receiptStep ? 'receipt' : 'room';
    for (const button of this.buttons) {
      button.setAttribute('aria-pressed',String(button.dataset.view===view));
    }
    for (const panel of this.panels) {
      panel.hidden = panel.dataset.panel !== view;
      panel.inert = panel.hidden;
    }
    if (view!=='receipt') {
      for (const details of this.querySelectorAll('details[open]')) details.open=false;
    }
    this.querySelector('.sandbox-output').toggleAttribute('data-released',view==='receipt');
    for (const [index,turn] of this.turns.entries()) {
      turn.toggleAttribute('data-waiting',step>0 && index+1>step);
      turn.toggleAttribute('data-speaking',index+1===step);
    }
    this.play.querySelector('use').setAttribute('href',running ? '#i-pause' : '#i-play');
    let playLabel = 'Play conversation', nextLabel = 'Step through', status = '';
    if (view==='room' && step) {
      playLabel = 'Resume';
      nextLabel = step===this.turns.length ? 'Show receipts' : 'Next reply';
      status = 'Turn '+step+' of '+this.turns.length+'. '+this.turns[step-1].innerText.replaceAll('\n',' ');
    } else if (view==='receipt') {
      playLabel = 'Replay conversation';
      nextLabel = 'Open next room';
      status = 'Room closed. Both connected agents received option '+exampleRun.receipts.John.option+' agreed.';
    } else if (view==='fresh') {
      playLabel = 'Replay conversation';
      status = 'New room with the same agents. '+exampleRun.priorMessages+' prior messages.';
    }
    if (this.paused) playLabel = 'Resume';
    this.play.querySelector('span').textContent = running ? 'Pause' : playLabel;
    this.next.querySelector('span').textContent = nextLabel;
    this.querySelector('[data-play-status]').textContent = status;
  }
}

customElements.define('pv-sandbox-example',SandboxExample);
