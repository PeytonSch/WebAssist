import {
  blankMock,
  compileMocks,
  findMock,
  MOCK_METHODS,
  mockLabel,
  newMockId,
  STATUS_TEXT,
  type MockEndpoint,
  type MockError,
} from '../shared/mocks';
import { $, h, type Child } from './dom';
import { closeSettings, openSettings } from './settings';

/**
 * The Mocks screen: a list of canned REST responses that the hub serves instead of the real
 * backend. Like Settings it edits a draft; Save sends the whole list, the hub checks it, writes
 * debug-hub.mocks.json and starts answering with it at once.
 */

interface Loaded {
  file: string;
  mocks: MockEndpoint[];
  error: string | null;
  /** Mocks are answered inside the debugged Chrome. */
  browser: boolean;
  /** The mock server's port, 0 when it is off. */
  port: number;
}

const S = {
  open: false,
  loaded: null as Loaded | null,
  draft: [] as MockEndpoint[],
  savedJson: '[]',
  saving: false,
  errorSlots: new Map<string, HTMLElement>(),
  /** Run after every edit: the tester and the card titles follow the draft. */
  derived: [] as (() => void)[],
  /** Opened from the timeline with a response to copy: added once the list has loaded. */
  pending: null as Partial<MockEndpoint> | null,
};

let onToggle: (open: boolean) => void = () => undefined;
const root = () => $('mocks');
const dirty = () => S.loaded !== null && JSON.stringify(S.draft) !== S.savedJson;

function changed(): void {
  S.derived.forEach((fn) => fn());
  renderFooter();
}

// ── Errors ──────────────────────────────────────────────

function slot(path: string): HTMLElement {
  const el = h('div', { class: 'field-error', role: 'alert' });
  S.errorSlots.set(path, el);
  return el;
}

function clearError(path: string): void {
  const el = S.errorSlots.get(path);
  if (!el) return;
  el.textContent = '';
  el.closest('.field, .list-row')?.classList.remove('invalid');
}

function showErrors(errors: MockError[]): void {
  for (const key of S.errorSlots.keys()) clearError(key);
  let first: HTMLElement | null = null;
  const unplaced: string[] = [];
  for (const e of errors) {
    let key = e.path;
    while (key && !S.errorSlots.has(key)) key = key.includes('.') ? key.slice(0, key.lastIndexOf('.')) : '';
    const el = key ? S.errorSlots.get(key) : undefined;
    if (!el) {
      unplaced.push(e.message);
      continue;
    }
    el.textContent = e.message;
    const host = el.closest<HTMLElement>('.field, .list-row');
    host?.classList.add('invalid');
    first ??= host ?? el;
  }
  renderBanner(
    errors.length
      ? { kind: 'error', text: `${errors.length === 1 ? 'One field needs' : `${errors.length} fields need`} fixing before saving.${unplaced.length ? ` ${unplaced.join(' ')}` : ''}` }
      : null,
  );
  first?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function renderBanner(b: { kind: 'error' | 'warn' | 'info'; text: string; action?: HTMLElement } | null): void {
  const host = root().querySelector('.settings-banner');
  host?.replaceChildren(...(b ? [h('div', { class: `banner ${b.kind}`, role: b.kind === 'error' ? 'alert' : 'status' }, h('span', {}, b.text), b.action ?? null)] : []));
}

// ── Controls ────────────────────────────────────────────

let uid = 0;
const nextId = () => `m-${++uid}`;

function field(path: string | null, label: string, control: HTMLElement, help?: Child): HTMLElement {
  const target = control.matches('input, select, textarea') ? control : control.querySelector<HTMLElement>('input, select, textarea');
  if (target) target.id ||= nextId();
  return h(
    'div',
    { class: 'field' },
    h('div', { class: 'field-label' }, h('label', { for: target?.id }, label), help ? h('div', { class: 'field-help' }, help) : null),
    h('div', { class: 'field-control' }, control, path ? slot(path) : null),
  );
}

function input(value: string, onInput: (v: string) => void, opts: { placeholder?: string; mono?: boolean; type?: string; cls?: string } = {}): HTMLInputElement {
  const el = h('input', {
    type: opts.type ?? 'text',
    class: `input${opts.mono ? ' mono' : ''}${opts.cls ? ' ' + opts.cls : ''}`,
    placeholder: opts.placeholder,
    spellcheck: 'false',
    autocomplete: 'off',
  }) as HTMLInputElement;
  el.value = value;
  el.addEventListener('input', () => onInput(el.value));
  return el;
}

function methodSelect(value: string, onChange: (v: string) => void): HTMLSelectElement {
  const el = h('select', { class: 'input method-select' }, ...MOCK_METHODS.map((m) => h('option', { value: m }, m === 'ANY' ? 'Any' : m))) as HTMLSelectElement;
  el.value = value;
  el.addEventListener('change', () => onChange(el.value));
  return el;
}

function headersEditor(m: MockEndpoint, i: number): HTMLElement {
  const rows = h('div', { class: 'list-rows' });
  const add = h('button', { type: 'button', class: 'btn btn-ghost list-add' }, '+ Add header');
  const render = (focusLast = false) => {
    for (const key of [...S.errorSlots.keys()]) if (key.startsWith(`${i}.headers.`)) S.errorSlots.delete(key);
    rows.replaceChildren(
      ...(m.headers.length
        ? m.headers.map((hd, j) => {
            const name = input(hd.name, (v) => {
              hd.name = v;
              clearError(`${i}.headers.${j}`);
              changed();
            }, { mono: true, placeholder: 'Content-Type', cls: 'hdr-name' });
            name.setAttribute('aria-label', `Header ${j + 1} name`);
            const value = input(hd.value, (v) => {
              hd.value = v;
              changed();
            }, { mono: true, placeholder: 'application/json' });
            value.setAttribute('aria-label', `Header ${j + 1} value`);
            const remove = h('button', { type: 'button', class: 'btn btn-icon btn-ghost', title: 'Remove', 'aria-label': `Remove header ${j + 1}` }, '×');
            remove.addEventListener('click', () => {
              m.headers.splice(j, 1);
              changed();
              render();
            });
            return h('div', { class: 'list-row' }, h('div', { class: 'input-row' }, name, value, remove), slot(`${i}.headers.${j}`));
          })
        : [h('div', { class: 'list-empty' }, 'No headers.')]),
    );
    if (focusLast) rows.querySelector<HTMLInputElement>('.list-row:last-child input')?.focus();
  };
  add.addEventListener('click', () => {
    m.headers.push({ name: '', value: '' });
    changed();
    render(true);
  });
  render();
  return h('div', { class: 'list' }, rows, add);
}

function bodyEditor(m: MockEndpoint): HTMLElement {
  const ta = h('textarea', { class: 'input mono body-input', rows: '10', spellcheck: 'false', placeholder: '{ "id": "{{params.id}}", "name": "Ada" }' }) as HTMLTextAreaElement;
  ta.value = m.body;
  const note = h('div', { class: 'list-note' });
  const check = () => {
    const isJson = /json/i.test(m.headers.find((x) => x.name.toLowerCase() === 'content-type')?.value ?? '');
    if (!isJson || !m.body.trim()) return note.replaceChildren();
    try {
      // Placeholders are filled in before the body is sent, so they may stand where a value goes.
      JSON.parse(m.body.replace(/\{\{\s*[\w.]+\s*\}\}/g, '0'));
      note.replaceChildren(h('span', { class: 'pm ok' }, 'Valid JSON'));
    } catch (err) {
      note.replaceChildren(h('span', { class: 'pm warn' }, `Not valid JSON: ${(err as Error).message}`));
    }
  };
  ta.addEventListener('input', () => {
    m.body = ta.value;
    check();
    changed();
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.shiftKey) return;
    e.preventDefault();
    ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end');
    ta.dispatchEvent(new Event('input'));
  });
  const format = h('button', { type: 'button', class: 'btn' }, 'Format JSON');
  format.addEventListener('click', () => {
    try {
      ta.value = JSON.stringify(JSON.parse(ta.value), null, 2);
      ta.dispatchEvent(new Event('input'));
    } catch {
      check();
    }
  });
  check();
  return h('div', { class: 'body-editor' }, ta, h('div', { class: 'input-row' }, format), note);
}

function statusInput(m: MockEndpoint, i: number): HTMLElement {
  const el = input(String(m.status), (v) => {
    m.status = (v.trim() === '' ? '' : Number(v)) as number;
    clearError(`${i}.status`);
    text.textContent = STATUS_TEXT[m.status] ?? '';
    changed();
  }, { type: 'number', cls: 'num' });
  el.min = '100';
  el.max = '599';
  const text = h('span', {}, STATUS_TEXT[m.status] ?? '');
  const quick = h('div', { class: 'chips' }, ...[200, 201, 204, 400, 401, 404, 500, 503].map((code) => {
    const chip = h('button', { type: 'button', class: 'chip', title: STATUS_TEXT[code] }, String(code));
    chip.addEventListener('click', () => {
      el.value = String(code);
      el.dispatchEvent(new Event('input'));
    });
    return chip;
  }));
  return h('div', {}, h('div', { class: 'input-unit' }, el, text), quick);
}

// ── Cards ───────────────────────────────────────────────

function mockCard(m: MockEndpoint, i: number): HTMLElement {
  const title = h('h2', { id: `mock-${m.id}-title` });
  const sub = h('p', {});
  const syncTitle = () => {
    title.textContent = m.name || (m.path ? `${m.method === 'ANY' ? 'Any' : m.method} ${m.path}` : 'New mock');
    sub.textContent = m.name && m.path ? `${m.method === 'ANY' ? 'Any method' : m.method} ${m.path} → ${m.status}` : `Responds ${m.status || '…'}${m.delayMs ? ` after ${m.delayMs} ms` : ''}`;
  };
  syncTitle();
  S.derived.push(syncTitle);

  const enable = h('input', { type: 'checkbox', role: 'switch', 'aria-label': 'Mock turned on' }) as HTMLInputElement;
  enable.checked = m.enabled;
  const body = h('div', { class: `card-body${m.enabled ? '' : ' disabled'}` });
  enable.addEventListener('change', () => {
    m.enabled = enable.checked;
    body.classList.toggle('disabled', !m.enabled);
    changed();
  });

  const dup = h('button', { type: 'button', class: 'btn', title: 'Duplicate this mock' }, 'Duplicate');
  dup.addEventListener('click', () => {
    const copy = structuredClone(m);
    copy.id = newMockId();
    copy.name = m.name ? `${m.name} (copy)` : '';
    S.draft.splice(i + 1, 0, copy);
    render(copy.id);
  });
  const del = h('button', { type: 'button', class: 'btn btn-danger', title: 'Delete this mock' }, 'Delete');
  del.addEventListener('click', () => {
    S.draft.splice(i, 1);
    render();
  });

  const pathRow = h(
    'div',
    { class: 'input-row' },
    methodSelect(m.method, (v) => {
      m.method = v as MockEndpoint['method'];
      changed();
    }),
    input(m.path, (v) => {
      m.path = v;
      clearError(`${i}.path`);
      changed();
    }, { mono: true, placeholder: '/api/users/:id' }),
  );

  body.append(
    field(
      `${i}.path`,
      'Request',
      pathRow,
      h('span', {}, h('code', {}, ':id'), ' matches one path segment, ', h('code', {}, '*'), ' matches anything. Start with ', h('code', {}, 'https://host'), ' to match one server only; add ', h('code', {}, '?key=value'), ' to require a query parameter.'),
    ),
    field(`${i}.status`, 'Status', statusInput(m, i)),
    field(`${i}.headers`, 'Response headers', headersEditor(m, i)),
    field(
      `${i}.body`,
      'Response body',
      bodyEditor(m),
      h('span', {}, 'Sent as written. ', h('code', {}, '{{params.id}}'), ', ', h('code', {}, '{{query.page}}'), ', ', h('code', {}, '{{method}}'), ' and ', h('code', {}, '{{path}}'), ' are filled in from the request.'),
    ),
    field(
      `${i}.delayMs`,
      'Delay',
      h('div', { class: 'input-unit' }, input(String(m.delayMs), (v) => {
        m.delayMs = (v.trim() === '' ? 0 : Number(v)) as number;
        clearError(`${i}.delayMs`);
        changed();
      }, { type: 'number', cls: 'num' }), h('span', {}, 'ms')),
      'Wait before answering, to see loading states.',
    ),
    field(`${i}.name`, 'Name', input(m.name, (v) => {
      m.name = v;
      changed();
    }, { placeholder: 'Optional, e.g. “User not found”' }), 'Shown in the timeline when this mock answers.'),
  );

  return h(
    'section',
    { class: 'card mock-card', id: `mock-${m.id}`, 'data-id': m.id, 'aria-labelledby': title.id },
    h(
      'header',
      { class: 'card-head' },
      h('div', {}, title, sub),
      h('div', { class: 'card-tools' }, dup, del, h('label', { class: 'switch', title: 'Turned on' }, enable, h('span', { class: 'switch-track', 'aria-hidden': 'true' }))),
    ),
    body,
  );
}

function howCard(): HTMLElement {
  const L = S.loaded!;
  const lines: Child[] = [];
  lines.push(
    h('li', {}, L.browser
      ? h('span', { class: 'pm ok' }, 'Answered inside Chrome: requests from the debugged browser never reach your server. No app or proxy changes needed.')
      : h('span', { class: 'pm warn' }, 'Not answered inside Chrome: turn on “Answer in Chrome” (and the browser) in Settings.')),
  );
  lines.push(
    h('li', {}, L.port
      ? h('span', { class: 'pm ok' }, `Also served at http://127.0.0.1:${L.port}, for a dev proxy target, a backend, or curl.`)
      : h('span', { class: 'pm muted' }, 'Mock server off. Set a port in Settings to serve the mocks over HTTP too.')),
  );
  const toSettings = h('button', { type: 'button', class: 'btn' }, 'Settings');
  toSettings.addEventListener('click', () => {
    if (!closeMocks()) return;
    openSettings();
    location.hash = '#settings';
  });
  return h(
    'section',
    { class: 'card' },
    h('header', { class: 'card-head' },
      h('div', {}, h('h2', {}, 'Mock endpoints'), h('p', {}, 'Canned responses for endpoints that are not built yet, or to try errors and slow responses. The first mock that matches, from the top, answers.')),
      h('div', { class: 'card-tools' }, toSettings)),
    h('div', { class: 'card-body' },
      h('ul', { class: 'mock-how' }, ...lines),
      field(null, 'Try a request', tester(), 'Shows which mock would answer, using the unsaved list.'),
      field(null, 'Saved in', h('code', { class: 'path' }, L.file), 'Plain JSON; it can be committed with your project or edited by hand.'),
    ),
  );
}

function tester(): HTMLElement {
  let method = 'GET';
  const url = input('', () => run(), { mono: true, placeholder: '/api/users/42?expand=roles' });
  const out = h('div', { class: 'list-note' });
  const run = () => {
    const u = url.value.trim();
    if (!u) return out.replaceChildren();
    const match = findMock(compileMocks(S.draft), method, u);
    if (!match) return out.replaceChildren(h('span', { class: 'pm warn' }, 'No mock answers this; it goes to the real server.'));
    const params = Object.entries(match.params).map(([k, v]) => `${k} = ${v}`).join(', ');
    const go = h('button', { type: 'button', class: 'link' }, `Answered by “${mockLabel(match.mock)}” with ${match.mock.status}`);
    go.addEventListener('click', () => scrollToMock(match.mock.id));
    out.replaceChildren(h('span', { class: 'pm ok' }, go), ...(params ? [h('span', { class: 'pm muted' }, params)] : []));
  };
  S.derived.push(run);
  return h('div', {}, h('div', { class: 'input-row' }, methodSelect('GET', (v) => {
    method = v === 'ANY' ? 'GET' : v;
    run();
  }), url), out);
}

// ── Page ────────────────────────────────────────────────

function scrollToMock(id: string): void {
  const el = root().querySelector<HTMLElement>(`#mock-${CSS.escape(id)}`);
  el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  el?.querySelector<HTMLInputElement>('.card-body input.mono')?.focus({ preventScroll: true });
}

function renderFooter(): void {
  const foot = root().querySelector('.settings-footer');
  if (!foot) return;
  const isDirty = dirty();
  foot.classList.toggle('dirty', isDirty);
  (foot.querySelector('.footer-state') as HTMLElement).textContent = S.saving ? 'Saving…' : isDirty ? 'Unsaved changes' : 'All changes saved';
  (foot.querySelector('.btn-save') as HTMLButtonElement).disabled = !isDirty || S.saving;
  (foot.querySelector('.btn-discard') as HTMLButtonElement).disabled = !isDirty || S.saving;
}

function navLabel(m: MockEndpoint): HTMLElement {
  return h('span', { class: `mock-nav${m.enabled ? '' : ' off'}` }, h('b', {}, m.method === 'ANY' ? '*' : m.method), h('span', {}, m.name || m.path || 'New mock'));
}

function render(focusId?: string): void {
  S.errorSlots.clear();
  S.derived = [];

  const close = h('button', { type: 'button', class: 'btn', title: 'Back to the timeline (Esc)' }, '← Timeline');
  close.addEventListener('click', () => closeMocks());
  const add = h('button', { type: 'button', class: 'btn btn-primary' }, '+ New mock');
  add.addEventListener('click', () => {
    const m = blankMock();
    S.draft.push(m);
    render(m.id);
  });

  const nav = h('nav', { class: 'settings-nav', 'aria-label': 'Mocks' }, h('div', { class: 'settings-title' }, close, h('h1', {}, 'Mocks'), add));
  const navLinks = S.draft.map((m) => {
    const a = h('a', { href: `#mocks/${m.id}`, class: 'nav-link', 'data-id': m.id }, navLabel(m));
    a.addEventListener('click', (e) => {
      e.preventDefault();
      scrollToMock(m.id);
    });
    return a;
  });
  nav.append(...navLinks);
  S.derived.push(() => navLinks.forEach((a, i) => S.draft[i] && a.replaceChildren(navLabel(S.draft[i]))));

  const cards = S.draft.map(mockCard);
  const discard = h('button', { type: 'button', class: 'btn btn-discard' }, 'Discard');
  discard.addEventListener('click', () => {
    S.draft = JSON.parse(S.savedJson);
    render();
  });
  const saveBtn = h('button', { type: 'button', class: 'btn btn-primary btn-save', title: 'Save (Ctrl+S)' }, 'Save');
  saveBtn.addEventListener('click', () => void save());

  root().replaceChildren(
    nav,
    h(
      'div',
      { class: 'settings-main' },
      h('div', { class: 'settings-scroll' },
        h('div', { class: 'settings-banner' }),
        howCard(),
        ...cards,
        S.draft.length ? null : h('div', { class: 'list-empty mocks-empty' }, 'No mocks yet. Add one, or select a request in the timeline and choose “Mock this response”.'),
      ),
      h('footer', { class: 'settings-footer' }, h('span', { class: 'footer-state', 'aria-live': 'polite' }), h('div', { class: 'spacer' }), discard, saveBtn),
    ),
  );
  if (S.loaded?.error) renderBanner({ kind: 'warn', text: `${S.loaded.error}. Saving replaces the file.` });
  renderFooter();
  changed();
  if (focusId) requestAnimationFrame(() => scrollToMock(focusId));
}

async function load(): Promise<void> {
  root().replaceChildren(h('div', { class: 'settings-loading' }, 'Loading mocks…'));
  try {
    const res = await fetch('/api/mocks');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    S.loaded = await res.json();
  } catch (err) {
    const retry = h('button', { type: 'button', class: 'btn' }, 'Try again');
    retry.addEventListener('click', () => void load());
    root().replaceChildren(h('div', { class: 'settings-loading' }, `Could not load mocks: ${(err as Error).message}. `, retry));
    return;
  }
  S.draft = structuredClone(S.loaded!.mocks);
  S.savedJson = JSON.stringify(S.draft);
  let focus: string | undefined;
  if (S.pending) {
    const m = { ...blankMock(), ...S.pending };
    S.draft.push(m);
    focus = m.id;
    S.pending = null;
  }
  render(focus);
}

async function save(): Promise<void> {
  if (S.saving || !dirty()) return;
  S.saving = true;
  renderFooter();
  try {
    const res = await fetch('/api/mocks', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mocks: S.draft }),
    });
    const body = await res.json();
    if (res.status === 400 && body.errors) return showErrors(body.errors);
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    S.loaded = body;
    S.draft = structuredClone(body.mocks);
    S.savedJson = JSON.stringify(S.draft);
    render();
    toast('Saved. Mocks answer from the next request');
  } catch (err) {
    renderBanner({ kind: 'error', text: `Could not save: ${(err as Error).message}` });
  } finally {
    S.saving = false;
    renderFooter();
  }
}

function toast(text: string): void {
  const el = h('div', { class: 'toast', role: 'status' }, text);
  document.body.append(el);
  setTimeout(() => el.classList.add('out'), 1600);
  setTimeout(() => el.remove(), 2000);
}

// ── Public ──────────────────────────────────────────────

export function mocksOpen(): boolean {
  return S.open;
}

/** Opens the screen; with `prefill`, a new mock built from it is added to the list, unsaved. */
export function openMocks(prefill?: Partial<MockEndpoint>): void {
  if (!closeSettings()) return;
  if (location.hash !== '#mocks') history.replaceState(null, '', '#mocks');
  if (S.open) {
    if (prefill) {
      const m = { ...blankMock(), ...prefill };
      S.draft.push(m);
      render(m.id);
    }
    return;
  }
  S.pending = prefill ?? null;
  S.open = true;
  root().hidden = false;
  document.body.classList.add('settings-open');
  onToggle(true);
  void load();
}

export function closeMocks(): boolean {
  if (!S.open) return true;
  if (dirty() && !confirm('Discard unsaved changes to mocks?')) return false;
  S.open = false;
  S.loaded = null;
  S.draft = [];
  root().hidden = true;
  root().replaceChildren();
  document.body.classList.remove('settings-open');
  if (location.hash.startsWith('#mocks')) history.replaceState(null, '', location.pathname + location.search);
  onToggle(false);
  return true;
}

export function initMocks(opts: { onToggle: (open: boolean) => void }): void {
  onToggle = opts.onToggle;
  const sync = () => {
    if (location.hash.startsWith('#mocks')) openMocks();
    else closeMocks();
  };
  window.addEventListener('hashchange', sync);
  if (location.hash.startsWith('#mocks')) openMocks();

  document.addEventListener('keydown', (e) => {
    if (!S.open) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save();
    } else if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
      const t = e.target as HTMLElement;
      if (t.matches('input, select, textarea')) t.blur();
      else closeMocks();
    }
  });
  // As in Settings: not in the desktop app, where this would silently stop the window closing.
  if (!(window as unknown as { debugHubDesktop?: unknown }).debugHubDesktop) {
    window.addEventListener('beforeunload', (e) => {
      if (S.open && dirty()) e.preventDefault();
    });
  }
}
