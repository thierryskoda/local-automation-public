const SVG_NS = 'http://www.w3.org/2000/svg';
const GITHUB_LINK = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(pull|issues)\/[0-9]+(#[A-Za-z0-9_-]+)?$/;
const ICONS = {
  github: 'M5 3.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0ZM5 12.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0ZM14 12.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0ZM3.5 5v6M12.5 11V7.5A2.5 2.5 0 0 0 10 5H7.5M9 3.2 7.2 5 9 6.8',
  whatsapp: 'M2.5 13.5 3.4 11A5.5 5.5 0 1 1 5.6 13l-3.1.5Z',
  schedule: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM8 4.8V8l2.2 1.6',
  slack: 'M6 2.5v11M10 2.5v11M2.5 6h11M2.5 10h11',
};

const $ = (selector) => document.querySelector(selector);
let snapshot = null;
let focusInput = null;
let openTip = null;
const openRuleDetails = new Set();

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'style') node.style.cssText = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function svg(tag, attributes = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'style') node.style.cssText = value;
    else node.setAttribute(key, value);
  }
  return node;
}

function icon(source) {
  const node = svg('svg', { class: 'icon', viewBox: '0 0 16 16', 'aria-hidden': 'true' });
  node.append(svg('path', { d: ICONS[source] ?? ICONS.github, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  return node;
}

function cable(kind) {
  return `--cable: var(--cable-${['review', 'dispatch', 'notify', 'capture'].includes(kind) ? kind : 'other'})`;
}

function link(text, url) {
  return typeof url === 'string' && GITHUB_LINK.test(url) ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, text) : text;
}

function elapsed(since) {
  const ms = Date.now() - Date.parse(since);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secondsPart = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${secondsPart}` : `${minutes}:${secondsPart}`;
}

function relative(iso) {
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} d ago`;
}

function duration(seconds) {
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 60) return `in ${seconds}s`;
  if (seconds < 3600) return `in ${Math.round(seconds / 60)} min`;
  return `in ${(seconds / 3600).toFixed(1)} h`;
}

function timer(since) {
  return el('span', { class: 'timer', 'data-since': since }, since ? elapsed(since) : '');
}

function copyButton(threadId) {
  if (!threadId) return null;
  const button = el('button', { class: 'copy', type: 'button', title: `Codex thread ${threadId}` }, 'Copy thread ID');
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(threadId);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Copy failed';
    }
    setTimeout(() => { button.textContent = 'Copy thread ID'; }, 1500);
  });
  return button;
}

function renderNow(data) {
  const running = data.projects.flatMap((project) => project.handlers.flatMap((handler) => handler.running.map((job) => ({ ...job, handler, project }))));
  const line = $('#now');
  const inputs = data.projects.reduce((sum, project) => sum + project.inputs.length, 0);
  if (running.length === 0) {
    line.replaceChildren(data.waiting
      ? `Between jobs. ${data.waiting} waiting to start.`
      : `Nothing running. Listening on ${inputs} ${inputs === 1 ? 'input' : 'inputs'}.`);
  } else if (running.length === 1) {
    const [job] = running;
    line.replaceChildren(`${job.handler.label}${job.ref ? ' on ' : ''}`, job.ref ? link(job.ref, job.url) : '', ' ', timer(job.since), data.waiting ? `, ${data.waiting} waiting` : '');
  } else {
    line.replaceChildren(`${running.length} jobs running`, data.waiting ? `, ${data.waiting} waiting` : '');
  }
  if (data.runner && data.runner.slots > 1) {
    line.append(el('span', { class: 'slots' }, `GitHub runner: ${data.runner.running} of ${data.runner.slots} slots in use`));
  }
  for (const problem of data.sourceProblems ?? []) {
    line.append(el('span', { class: 'problem' }, problem));
  }
}

function handlerState(handler) {
  if (handler.attention) return el('div', { class: 'state bad' }, handler.attention);
  const counts = [handler.running.length && `${handler.running.length} running`, handler.waiting && `${handler.waiting} waiting`].filter(Boolean);
  if (counts.length) return el('div', { class: `state${handler.running.length ? ' live' : ''}` }, counts.join(' · '));
  return el('div', { class: 'state' }, handler.last ? `Last: ${handler.last.outcome}, ${relative(handler.last.at)}` : 'No runs yet');
}

function handlerLed(handler) {
  if (handler.running.length) return 'live';
  if (handler.attention) return 'bad';
  return '';
}

function renderProject(project) {
  const kinds = new Map(project.handlers.map((handler) => [handler.id, handler.kind]));
  const runningCount = project.handlers.reduce((sum, handler) => sum + handler.running.length, 0);
  const ins = el('ul', { class: 'jacks ins', 'aria-label': `What ${project.name} listens to` }, project.inputs.map((input) => {
    const targets = input.handlers.map((id) => project.handlers.find((handler) => handler.id === id)?.label).filter(Boolean);
    const row = el('li', { class: 'row input', 'data-input': input.id, tabindex: '0', 'aria-label': `${input.label}, ${input.detail}. Goes to ${targets.join(' and ')}.` },
      icon(input.source),
      el('span', { class: 'label' }, el('b', {}, input.label), el('small', {}, input.detail)),
      el('span', { class: 'plugs', 'aria-hidden': 'true' }, input.handlers.map((id) => el('i', { class: 'plug', style: cable(kinds.get(id)) }))),
      el('span', { class: 'jack', 'data-jack': input.id, 'aria-hidden': 'true' }));
    for (const type of ['mouseenter', 'focus']) row.addEventListener(type, () => setFocus(input.id));
    for (const type of ['mouseleave', 'blur']) row.addEventListener(type, () => setFocus(null));
    return row;
  }));
  const outs = el('ul', { class: 'jacks outs', 'aria-label': `What handles ${project.name}` }, project.handlers.map((handler) => {
    const tipId = handler.about ? `tip-${handler.id.replace(/[^A-Za-z0-9-]/g, '-')}` : null;
    const row = el('li', { class: `row output${openTip === handler.id ? ' held' : ''}`, 'data-handler': handler.id, style: cable(handler.kind), tabindex: tipId ? '0' : null, 'aria-describedby': tipId },
      el('span', { class: 'jack', 'data-jack': handler.id, 'aria-hidden': 'true' }),
      el('i', { class: `led ${handlerLed(handler)}`, 'aria-hidden': 'true' }),
      el('span', { class: 'label' }, el('b', {}, handler.label), handlerState(handler)),
      tipId ? el('span', { class: 'tip', id: tipId, role: 'tooltip' }, handler.about) : null);
    for (const type of ['mouseenter', 'focus']) row.addEventListener(type, () => { openTip = handler.id; });
    for (const type of ['mouseleave', 'blur']) row.addEventListener(type, () => { if (openTip === handler.id) openTip = null; row.classList.remove('held'); });
    return row;
  }));
  const cables = svg('svg', { class: 'cables', 'aria-hidden': 'true' });
  const patch = el('div', { class: 'patch' }, cables, ins, outs);
  const details = project.rules?.length ? el('details', { class: 'rule-details', open: openRuleDetails.has(project.id) ? '' : null },
    el('summary', {}, `${project.rules.length} GitHub ${project.rules.length === 1 ? 'rule' : 'rules'} · show exact wiring`),
    el('ul', {}, project.rules.map((rule) => el('li', {},
      el('strong', {}, rule.name),
      el('span', {}, `${rule.repository} · ${rule.event} · ${rule.filters}`),
      el('span', {}, `Script: ${rule.handlerPath || 'no script path in command'}`),
      el('span', {}, `Working directory: ${rule.workingDirectory || 'unspecified'}`),
      el('span', {}, `${rule.running} running · ${rule.waiting} waiting · Latest: ${rule.last ? `${rule.last.outcome} (${relative(rule.last.at)})` : 'no completed run recorded'}`))))) : null;
  details?.addEventListener('toggle', () => {
    if (details.open) openRuleDetails.add(project.id);
    else openRuleDetails.delete(project.id);
  });
  return el('article', { class: 'module', 'data-project': project.id },
    ['tl', 'tr', 'bl', 'br'].map((corner) => el('span', { class: `screw ${corner}`, 'aria-hidden': 'true' })),
    el('div', { class: 'module-head' },
      el('h2', {}, project.name),
      el('span', {}, runningCount ? `${runningCount} running` : 'idle'),
      (project.problems ?? []).map((problem) => el('strong', { class: 'problem' }, problem))),
    patch, details);
}

function center(node, origin) {
  const box = node.getBoundingClientRect();
  return { x: box.left + box.width / 2 - origin.left, y: box.top + box.height / 2 - origin.top };
}

function drawCables(module, project) {
  const patch = module.querySelector('.patch');
  const layer = patch.querySelector('.cables');
  const origin = patch.getBoundingClientRect();
  layer.setAttribute('viewBox', `0 0 ${origin.width} ${origin.height}`);
  layer.replaceChildren();
  const jacks = new Map([...patch.querySelectorAll('[data-jack]')].map((node) => [node.dataset.jack, node]));
  for (const input of project.inputs) {
    for (const handlerId of input.handlers) {
      const handler = project.handlers.find((candidate) => candidate.id === handlerId);
      const from = jacks.get(input.id);
      const to = jacks.get(handlerId);
      if (!handler || !from || !to) continue;
      const a = center(from, origin);
      const b = center(to, origin);
      const reach = (b.x - a.x) * 0.42;
      const sag = 16 + Math.abs(b.y - a.y) * 0.12;
      const d = `M ${a.x} ${a.y} C ${a.x + reach} ${a.y + sag}, ${b.x - reach} ${b.y + sag}, ${b.x} ${b.y}`;
      const live = handler.running.some((job) => job.input === input.id || (!job.input && input.handlers.length === 1));
      const group = svg('g', { 'data-input': input.id, 'data-handler': handlerId, class: live ? 'live' : '', style: cable(handler.kind) });
      group.append(
        svg('path', { class: 'shade', d }),
        svg('path', { class: 'body', d }),
        svg('path', { class: 'shine', d }));
      if (live) group.append(svg('path', { class: 'pulse', d, pathLength: '100' }));
      layer.append(group);
    }
  }
  applyFocus(module);
}

function applyFocus(module) {
  const patch = module.querySelector('.patch');
  const project = snapshot?.projects.find((candidate) => candidate.id === module.dataset.project);
  const input = focusInput && project?.inputs.find((candidate) => candidate.id === focusInput);
  patch.classList.toggle('focusing', Boolean(input));
  for (const node of patch.querySelectorAll('[data-input], [data-handler]')) {
    const lit = input && (node.dataset.input === input.id || (!node.dataset.input && input.handlers.includes(node.dataset.handler)));
    node.classList.toggle('lit', Boolean(lit));
  }
}

function setFocus(inputId) {
  focusInput = inputId;
  for (const module of document.querySelectorAll('.module')) applyFocus(module);
}

function renderActivity(activity, projects) {
  const kinds = new Map(projects.flatMap((project) => project.handlers.map((handler) => [handler.id, handler.kind])));
  const list = $('#activity');
  if (!activity.length) {
    list.replaceChildren(el('li', {}, el('span', { class: 'empty' }, 'No jobs yet.')));
    return;
  }
  list.replaceChildren(...activity.map((item) => el('li', { class: [item.state, item.tone === 'bad' ? 'bad' : ''].filter(Boolean).join(' ') },
    el('time', { datetime: item.at, title: new Date(item.at).toLocaleString() }, new Date(item.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })),
    el('i', { class: 'swatch', style: cable(kinds.get(item.handlerId)), 'aria-hidden': 'true' }),
    el('span', { class: 'what' },
      el('span', { class: 'title' }, item.handler, item.ref ? ' · ' : '', item.ref ? link(item.ref, item.url) : ''),
      el('span', { class: 'trigger' }, triggerText(item.trigger), ` · ${item.project}`)),
    el('span', { class: `result ${item.tone ?? ''}` }, statusText(item), copyButton(item.threadId)))));
}

function triggerText(trigger) {
  if (!trigger) return '';
  const label = link(trigger.label, trigger.url);
  return el('span', {}, label, trigger.actor ? ` by ${trigger.actor}` : '', trigger.count > 1 ? ` +${trigger.count - 1} earlier` : '');
}

function statusText(item) {
  if (item.state === 'running') return el('span', {}, 'running', item.phase ? ` · ${item.phase}` : '', ' ', timer(item.since));
  if (item.state === 'waiting') return item.reason;
  return `${item.outcome}${item.durationSeconds ? ` ${duration(item.durationSeconds)}` : ''}`;
}

function focusedRow() {
  const node = document.activeElement?.closest?.('#projects [data-handler], #projects [data-input]');
  return node ? `[data-${node.dataset.input ? 'input' : 'handler'}="${CSS.escape(node.dataset.input ?? node.dataset.handler)}"]` : null;
}

function render(data) {
  snapshot = data;
  renderNow(data);
  const refocus = focusedRow();
  const board = $('#projects');
  if (!data.projects.length) {
    board.replaceChildren(el('div', { class: 'module empty-board' }, 'Nothing is set up to listen yet.'));
  } else {
    board.replaceChildren(...data.projects.map(renderProject));
    for (const module of board.querySelectorAll('.module')) drawCables(module, data.projects.find((project) => project.id === module.dataset.project));
  }
  if (refocus) board.querySelector(`.row${refocus}`)?.focus({ preventScroll: true });
  renderActivity(data.activity, data.projects);
}

function redraw() {
  if (!snapshot) return;
  for (const module of document.querySelectorAll('.module[data-project]')) drawCables(module, snapshot.projects.find((project) => project.id === module.dataset.project));
}

function tick() {
  for (const node of document.querySelectorAll('[data-since]')) node.textContent = elapsed(node.dataset.since);
}

function connect() {
  const stream = new EventSource('/api/stream');
  stream.addEventListener('message', (message) => {
    $('#link').hidden = true;
    const data = JSON.parse(message.data);
    if (data.error) {
      $('#now').textContent = 'The deck could not read the automation state.';
      return;
    }
    render(data);
  });
  stream.addEventListener('error', () => { $('#link').hidden = false; });
}

new ResizeObserver(redraw).observe(document.documentElement);
setInterval(tick, 1000);
connect();
