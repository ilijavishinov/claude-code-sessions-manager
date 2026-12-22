'use strict';
const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('hub:' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { v === null ? localStorage.removeItem('hub:' + k) : localStorage.setItem('hub:' + k, JSON.stringify(v)); } catch { /* storage full */ } },
};
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}
let toastTimer;
function toast(msg) {
  $('toast').textContent = msg; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}
async function api(path, body) {
  let r;
  try {
    r = await fetch('/api/' + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  } catch { throw new Error("Claude Hub isn't responding. Check that it is still running."); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Request failed');
  return d;
}
const attempt = fn => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); } };

/* ---------- shared state ---------- */
const MODES = { default: 'Ask first', acceptEdits: 'Accept edits', plan: 'Plan only', auto: 'Auto' };
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
let models = ['opus', 'sonnet', 'haiku', 'fable'].map(v => ({ value: v, displayName: v[0].toUpperCase() + v.slice(1) }));
let commands = [], sessions = [], home = '';
let cur = null;                 // the open conversation, null on the new-chat page
const unread = new Set();
let images = [];

const short = p => !p ? '' : p === home ? '~' : p.startsWith(home + '/') ? '~' + p.slice(home.length) : p;
const base = p => p === home ? 'Home folder' : (p || '').split('/').filter(Boolean).pop() || p || '';
function ago(ts) {
  const s = Date.now() / 1000 - ts;
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return new Date(ts * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
function dayGroup(ts) {
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const days = (d0 - ts * 1000) / 864e5;
  if (days <= 0) return 'Today';
  if (days <= 1) return 'Yesterday';
  if (days <= 7) return 'Last 7 days';
  return new Date(ts * 1000).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

/* ---------- sidebar ---------- */
let groupBy = store.get('group', 'time'), showTemp = store.get('temp', false), lastList = '';
function drawList() {
  const words = $('search').value.toLowerCase().split(/\s+/).filter(Boolean);
  const temps = sessions.filter(s => s.temp).length;
  $('temp').hidden = !temps;
  $('temp').textContent = showTemp ? 'Hide temporary-folder sessions' : `Show ${temps} temporary-folder session${temps === 1 ? '' : 's'}`;
  const shown = sessions.filter(s => (showTemp || !s.temp || s.live || s.id === cur?.id) &&
    words.every(w => `${s.title} ${s.cwd} ${s.prompt}`.toLowerCase().includes(w)));
  const groups = new Map();
  const put = (g, s) => groups.has(g) ? groups.get(g).push(s) : groups.set(g, [s]);
  const open = s => s.live || s.terminal;
  shown.filter(open).forEach(s => put('Open now', s));
  shown.filter(s => !open(s)).forEach(s => put(groupBy === 'folder' ? short(s.cwd) : dayGroup(s.active), s));
  const sig = JSON.stringify([...groups].map(([g, l]) => [g, l.map(s => [s.id, s.title, ago(s.active), s.live, s.terminal?.status, unread.has(s.id)])])) + cur?.id;
  if (sig === lastList) return;
  lastList = sig;
  const focus = document.activeElement?.closest?.('.row')?.getAttribute('href');
  const out = [];
  for (const [g, list] of groups) {
    out.push(h('h2', { title: g }, g));
    for (const s of list) {
      const tag = s.live?.asks ? ['needs', 'Needs you'] : s.live?.busy ? ['work', 'Working']
        : s.live ? ['live', s.live.tasks ? 'Background task' : 'Ready']
        : s.terminal ? ['term', s.terminal.status === 'busy' ? 'Working in terminal' : 'In terminal'] : null;
      out.push(h('a', { class: 'row' + (unread.has(s.id) ? ' unread' : ''), href: '#/s/' + s.id, 'aria-current': s.id === cur?.id ? 'page' : null, title: s.title + '\n' + short(s.cwd) },
        h('b', {}, s.title),
        h('span', {}, tag && h('em', { class: tag[0] }, tag[1]), h('span', { class: 'f' }, base(s.cwd)), h('span', { class: 't' }, ago(s.active)))));
    }
  }
  if (!out.length) out.push(h('p', { class: 'none' }, words.length ? 'No sessions match that search.' : 'No sessions yet. Start a chat to create one.'));
  $('list').replaceChildren(...out);
  if (focus) $('list').querySelector(`[href="${focus}"]`)?.focus();
}
let loadedOnce = false;
async function loadSessions() {
  const d = await api('sessions');
  const before = new Map(sessions.map(s => [s.id, s]));
  home = d.home; sessions = d.sessions;
  if (d.models.length) models = d.models;
  if (d.commands.length) commands = d.commands;
  for (const s of sessions) {
    const was = before.get(s.id)?.live;
    const watching = s.id === cur?.id && !document.hidden;
    if (loadedOnce && was) {
      if (s.live?.asks > was.asks) { if (!watching) unread.add(s.id); notify(s, 'Claude needs your answer'); }
      else if (was.busy && !s.live?.busy) { if (!watching) unread.add(s.id); notify(s, 'Claude finished'); }
    }
  }
  loadedOnce = true;
  drawList(); drawHead(); drawTitle();
}
function notify(s, what) {
  if (!document.hidden && s.id === cur?.id) return;
  if (!store.get('notify', false) || !('Notification' in window) || Notification.permission !== 'granted') return;
  const n = new Notification(what, { body: s.title, tag: s.id });
  n.onclick = () => { window.focus(); location.hash = '#/s/' + s.id; n.close(); };
}
function drawNotify() {
  const on = store.get('notify', false) && 'Notification' in window && Notification.permission === 'granted';
  $('notify').textContent = on ? 'Notifications are on. Turn off' : 'Notify me when Claude finishes';
}
$('notify').onclick = async () => {
  if (store.get('notify', false) && Notification.permission === 'granted') store.set('notify', false);
  else {
    const p = 'Notification' in window ? await Notification.requestPermission() : 'denied';
    if (p === 'granted') store.set('notify', true);
    else toast('This browser is blocking notifications for this page. Allow them in the site settings.');
  }
  drawNotify();
};
$('temp').onclick = () => { showTemp = !showTemp; store.set('temp', showTemp); drawList(); };
$('search').oninput = drawList;
$('search').onkeydown = e => { if (e.key === 'Enter') $('list').querySelector('.row')?.click(); if (e.key === 'Escape') { e.target.value = ''; drawList(); } };
function drawSeg() { document.querySelectorAll('[data-group]').forEach(b => b.setAttribute('aria-pressed', b.dataset.group === groupBy)); }
document.querySelectorAll('[data-group]').forEach(b => { b.onclick = () => { groupBy = b.dataset.group; store.set('group', groupBy); drawSeg(); drawList(); }; });
$('menu').onclick = () => document.body.classList.toggle('menu');
$('veil').onclick = () => document.body.classList.remove('menu');

/* ---------- markdown ---------- */
marked.use({ gfm: true });
function md(text, final = true) {
  const el = h('div', { class: 'md' });
  el.innerHTML = DOMPurify.sanitize(marked.parse(text), { FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'], FORBID_ATTR: ['style', 'id'] });
  el.querySelectorAll('a').forEach(a => {
    if (/^(https?:|mailto:)/i.test(a.getAttribute('href') || '')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    else a.removeAttribute('href');
  });
  if (final) el.querySelectorAll('pre > code').forEach(c => {
    const lang = /language-([\w+-]+)/.exec(c.className)?.[1], raw = c.textContent;
    if (lang && hljs.getLanguage(lang) && raw.length < 40000) c.innerHTML = hljs.highlight(raw, { language: lang, ignoreIllegals: true }).value;
    const pre = c.parentElement, box = h('div', { class: 'codebox' });
    pre.replaceWith(box);
    box.append(pre, h('button', { class: 'btn', type: 'button', onclick: e => copy(raw, e.target) }, 'Copy'));
  });
  return el;
}
async function copy(text, btn) {
  try { await navigator.clipboard.writeText(text); } catch { return toast('The browser did not allow copying.'); }
  const was = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => { btn.textContent = was; }, 1400);
}

/* ---------- conversation items ---------- */
const rel = p => cur?.cwd && p?.startsWith(cur.cwd + '/') ? p.slice(cur.cwd.length + 1) : short(p);
function toolLabel(name, i) {
  i = i || {};
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  const nice = { Bash: 'Run', Read: 'Read', Write: 'Write', Edit: 'Edit', Grep: 'Search', Glob: 'Find files', Agent: 'Agent', Task: 'Agent', WebFetch: 'Fetch', WebSearch: 'Web search', AskUserQuestion: 'Question', ExitPlanMode: 'Plan', ToolSearch: 'Load tools' }[name];
  const what = name === 'Bash' ? i.description || i.command
    : i.file_path ? rel(i.file_path)
    : i.pattern || i.description || i.query || i.url || i.skill || i.subject
    || i.questions?.[0]?.question || Object.values(i).find(v => typeof v === 'string') || '';
  return [m ? m[2].replace(/_/g, ' ') + ' · ' + m[1].replace(/^claude_ai_/, '').replace(/_/g, ' ') : nice || name, String(what).split('\n')[0].slice(0, 200)];
}
function inputView(name, i) {
  if (name === 'Bash' && i.command) return [h('pre', {}, '$ ' + i.command)];
  if (name === 'Edit' && typeof i.old_string === 'string') return [diff(i.old_string, i.new_string || '')];
  if (name === 'Write' && typeof i.content === 'string') return [h('pre', {}, i.content)];
  if ((name === 'Agent' || name === 'Task') && i.prompt) return [h('pre', {}, i.prompt)];
  if (name === 'ExitPlanMode' && i.plan) return [md(i.plan)];
  if (name === 'Read' || !Object.keys(i).length) return Object.keys(i).length > 1 || i.file_path ? [h('pre', {}, Object.entries(i).map(([k, v]) => `${k}: ${v}`).join('\n'))] : [];
  return [h('pre', {}, JSON.stringify(i, null, 2))];
}
function diff(a, b) {
  const A = a.split('\n'), B = b.split('\n');
  let s = 0, e = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  while (e < A.length - s && e < B.length - s && A[A.length - 1 - e] === B[B.length - 1 - e]) e++;
  const line = (c, sign) => t => h('div', { class: c }, sign + ' ' + t);
  return h('pre', { class: 'diff' }, A.slice(Math.max(0, s - 3), s).map(line('', ' ')), A.slice(s, A.length - e).map(line('d', '-')),
    B.slice(s, B.length - e).map(line('a', '+')), A.slice(A.length - e, A.length - e + 3).map(line('', ' ')));
}
const imgUrl = at => `/api/sessions/${cur.id}/image?at=${at}`;
const pics = list => list?.length ? h('div', { class: 'pics' }, list.map(at => h('a', { href: imgUrl(at), target: '_blank' }, h('img', { src: imgUrl(at), alt: 'Attached image', loading: 'lazy' })))) : null;

function toolEl(it) {
  const [name, what] = toolLabel(it.name, it.input);
  const st = h('span', { class: 'st' }), body = h('div', { class: 'body' });
  const el = h('details', { class: 'tool' }, h('summary', {}, h('span', { class: 'name' }, name), h('span', { class: 'what' }, what), st), body);
  const sid = cur.id;
  const fill = () => {
    const kids = inputView(it.name, it.input);
    if (it.cut) kids.push(more(sid, it.o, it.tid, full => { it.input = full.input; it.cut = false; fill(); }));
    if (it.res) {
      if (it.res.text || it.res.imgs.length) kids.push(h('h4', {}, it.res.err ? 'Error' : 'Result'));
      if (it.res.text) kids.push(h('pre', {}, it.res.text));
      if (it.res.cut) kids.push(more(sid, it.res.o, it.tid, full => { it.res.text = full.text; it.res.cut = false; fill(); }));
      if (it.res.imgs.length) kids.push(pics(it.res.imgs));
    }
    body.replaceChildren(...kids);
  };
  el.update = () => {
    const live = cur?.live?.alive && cur.live.busy || cur?.terminal;
    el.className = 'tool' + (it.res ? it.res.err ? ' bad' : '' : live ? ' run' : '');
    st.textContent = it.res ? it.res.err ? 'Failed' : '' : live ? 'Running' : 'No result';
    if (el.open) fill();
  };
  el.setResult = res => { it.res = res; el.update(); };
  el.addEventListener('toggle', () => { if (el.open) fill(); });
  el.update();
  return el;
}
const more = (sid, o, tid, done) => h('button', { class: 'quiet', type: 'button', onclick: attempt(async () => done(await api(`sessions/${sid}/full?o=${o}&tid=${encodeURIComponent(tid)}`))) }, 'Show all of it');

function userEl(text, imgs, extra) {
  const el = h('div', { class: 'user' }, imgs, text, extra);
  if (text.length > 1400 || text.split('\n').length > 16) {
    el.classList.add('long'); el.title = 'Show the whole message';
    el.onclick = () => { el.classList.remove('long'); el.title = ''; };
  }
  return el;
}
function itemEl(it) {
  if (it.k === 'user') { const el = userEl(it.text, pics(it.imgs)); if (it.ts && !el.title) el.title = new Date(it.ts * 1000).toLocaleString(); return el; }
  if (it.k === 'text') { const el = md(it.text); if (it.err) el.classList.add('err'); return el; }
  if (it.k === 'think') return it.text.trim() ? h('details', { class: 'think' }, h('summary', {}, it.ms ? `Thought for ${Math.max(1, Math.round(it.ms / 1000))}s` : 'Thinking'), h('div', { class: 'body' }, it.text)) : null;
  if (it.k === 'tool') return toolEl(it);
  if (it.kind === 'summary') return h('details', { class: 'sum' }, h('summary', {}, 'Summary Claude continued from'), h('div', { class: 'body' }, it.text));
  if (it.kind === 'output') return h('pre', { class: 'out' }, it.text);
  return h('div', { class: 'line' + (it.kind === 'compact' ? ' rule' : '') }, it.text);
}
function addItems(list, where) {
  const frag = document.createDocumentFragment();
  for (const it of list) {
    if (it.k === 'user') cur.seen.add(it.id);
    if (it.key) { cur.seen.add(it.key); dropBlock(it.key); }
    const el = itemEl(it);
    if (!el) continue;
    if (it.k === 'tool') cur.tools.set(it.tid, el);
    frag.append(el);
  }
  where === 'top' ? $('items').prepend(frag) : $('items').append(frag);
}

/* text that is still being written */
function setBlock(b) {
  if (cur.seen.has(b.key) || cur.blocks.has(b.key)) return;
  const el = h('div', {});
  cur.blocks.set(b.key, { ...b, el });
  $('stream').append(el);
  paintBlock(b.key);
}
function dropBlock(key) { const b = cur.blocks.get(key); if (b) { b.el.remove(); cur.blocks.delete(key); } }
function clearBlocks() { for (const k of [...cur.blocks.keys()]) dropBlock(k); }
const dirty = new Set(); let raf = 0;
function paintBlock(key) {
  dirty.add(key);
  raf ||= requestAnimationFrame(() => {
    raf = 0;
    for (const k of dirty) {
      const b = cur?.blocks.get(k);
      if (!b) continue;
      if (b.k === 'text') b.el.replaceChildren(md(b.text, false));
      else if (b.k === 'tool') b.el.replaceChildren(h('div', { class: 'tool run' }, h('summary', {}, h('span', { class: 'name' }, toolLabel(b.name, {})[0]), h('span', { class: 'st' }, 'Preparing'))));
      else if (b.text) b.el.replaceChildren(h('details', { class: 'think', open: true }, h('summary', {}, 'Thinking'), h('div', { class: 'body' }, b.text)));
    }
    dirty.clear(); stick();
  });
}

/* ---------- scrolling ---------- */
let pinned = true;
const sc = $('scroll');
sc.addEventListener('scroll', () => { pinned = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 60; $('jump').hidden = pinned || !cur; });
function stick(force) { if (force) pinned = true; if (pinned && cur) sc.scrollTop = sc.scrollHeight; }
new ResizeObserver(() => stick()).observe($('chat'));
new ResizeObserver(() => { $('jump').style.bottom = $('dock').offsetHeight + 10 + 'px'; stick(); }).observe($('dock'));
$('jump').onclick = () => stick(true);

/* ---------- open conversation ---------- */
function connect() {
  const me = cur, es = new EventSource(`/api/sessions/${me.id}/stream`);
  me.es = es;
  es.onmessage = e => { if (cur === me) onEvent(JSON.parse(e.data)); };
  es.onerror = async () => {
    es.close();
    if (cur !== me) return;
    me.lost = true; drawStatus();
    // The stream ends when the server restarts, or when the session doesn't exist.
    try {
      await loadSessions();
      if (cur === me && !sessions.some(s => s.id === me.id)) { toast('That session was not found.'); location.hash = '#/new'; return; }
    } catch { /* server is down; keep trying */ }
    setTimeout(() => { if (cur === me) connect(); }, 1500);
  };
}
function onEvent(d) {
  if (d.t === 'init') {
    const keep = sc.scrollTop, wasPinned = pinned;
    cur.lost = false; cur.start = d.start; cur.live = d.live; cur.terminal = d.terminal; cur.modelName = d.model; cur.context = d.context;
    cur.seen.clear(); cur.tools.clear(); clearBlocks(); $('items').replaceChildren();
    addItems(d.items); (d.blocks || []).forEach(setBlock);
    $('earlier').hidden = !d.start;
    drawLive(); drawHead();
    if (cur.ready && !wasPinned) sc.scrollTop = keep; else stick(true);
    cur.ready = true;
  } else if (d.t === 'items') { addItems(d.items); drawPending(); stick(); }
  else if (d.t === 'result') { cur.tools.get(d.tid)?.setResult(d.res); }
  else if (d.t === 'block') setBlock(d.b);
  else if (d.t === 'delta') { const b = cur.blocks.get(d.key); if (b) { b.text += d.text; paintBlock(d.key); } }
  else if (d.t === 'live') {
    const was = cur.live?.busy;
    cur.live = d.live; drawLive();
    if (was && !d.live.busy) { const me = cur; setTimeout(() => { if (cur === me && !me.live?.busy) clearBlocks(); }, 1500); refreshSoon(); }
  } else if (d.t === 'terminal') { cur.terminal = d.terminal; drawLive(); refreshSoon(); }
  else if (d.t === 'facts') { cur.modelName = d.model; cur.context = d.context; drawHead(); }
  else if (d.t === 'changed') refreshSoon();
}
let soon;
function refreshSoon() { clearTimeout(soon); soon = setTimeout(() => loadSessions().catch(() => {}), 150); }

const alive = () => !!cur?.live?.alive;
function drawLive() {
  drawPending(); drawStatus(); drawAsks(); drawControls();
  cur.tools.forEach(el => el.update());
}
function drawPending() {
  const list = (cur.live?.pending || []).filter(p => !cur.seen.has(p.id));
  $('pending').replaceChildren(...list.map(p => {
    const el = userEl(p.text, null, h('small', {}, p.imgs ? `${p.imgs} image${p.imgs > 1 ? 's' : ''}` : '', !p.started && cur.live.busy && cur.blocks.size ? ' Queued' : ''));
    el.classList.add('wait'); return el;
  }));
  stick();
}
const dur = s => s < 60 ? `${Math.floor(s)}s` : `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`;
function drawStatus() {
  if (!cur) return;
  const L = cur.live, out = [];
  if (cur.lost) out.push(h('div', { class: 'bad' }, 'Connection lost. Reconnecting…'));
  else if (L?.busy && L.perms.length) out.push(h('div', {}, 'Waiting for your answer below'));
  else if (L?.busy) out.push(h('div', {}, h('span', { class: 'pulse' }), `${L.activity === 'compacting' ? 'Compacting the conversation' : 'Working'} · ${dur(Math.max(0, Date.now() / 1000 - L.since))}`));
  else if (cur.terminal?.status === 'busy') out.push(h('div', {}, h('span', { class: 'pulse' }), 'Working in the terminal'));
  if (!cur.lost && L?.tasks?.length) out.push(h('div', { class: 'bg' }, 'Running in the background: ' + L.tasks.join(', ')));
  if (L?.error) out.push(h('div', { class: 'bad' }, L.error));
  $('status').replaceChildren(...out);
}
setInterval(() => { if (cur?.live?.busy) drawStatus(); }, 1000);
const pretty = id => { const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(id); return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}` : id; };
function drawHead() {
  if (!cur) {
    $('title').textContent = 'New chat'; $('where').textContent = '';
    $('copycmd').hidden = $('closechat').hidden = true; return;
  }
  const s = sessions.find(x => x.id === cur.id);
  if (s) { cur.cwd = s.cwd; cur.title = s.title; cur.mode ??= MODES[s.mode] ? s.mode : 'default'; }
  $('title').textContent = cur.title || 'New session';
  const m = models.find(x => x.resolvedModel === cur.modelName && x.value !== 'default');
  $('where').textContent = [short(cur.cwd), cur.modelName && (m?.displayName || pretty(cur.modelName)), cur.context && `${Math.round(cur.context / 1000)}k tokens in context`].filter(Boolean).join(' · ');
  $('copycmd').hidden = false; $('closechat').hidden = !alive();
}
function drawTitle() {
  const asks = sessions.filter(s => s.live?.asks).length;
  document.title = (asks ? `(${asks}) ` : '') + (cur?.title ? cur.title + ' – ' : '') + 'Claude Hub';
}
$('earlier').onclick = attempt(async () => {
  const me = cur; $('earlier').disabled = true;
  try {
    const d = await api(`sessions/${me.id}/items?before=${me.start}`);
    if (cur !== me) return;
    const from = sc.scrollHeight - sc.scrollTop;
    pinned = false; addItems(d.items, 'top'); me.start = d.start; $('earlier').hidden = !d.start;
    sc.scrollTop = sc.scrollHeight - from;
  } finally { $('earlier').disabled = false; }
});
const quote = s => /^[\w./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
$('copycmd').onclick = e => copy(`cd ${quote(cur.cwd)} && claude --resume ${cur.id}`, e.target);
$('closechat').onclick = attempt(async () => {
  const L = cur.live;
  if ((L?.busy || L?.tasks?.length) && !confirm('Claude is still working in this session. Close it anyway?')) return;
  await api(`sessions/${cur.id}/close`, {});
});

/* ---------- approvals and questions ---------- */
function drawAsks() {
  const asks = cur?.live?.perms || [], have = new Map([...$('asks').children].map(el => [el.dataset.id, el]));
  have.forEach((el, id) => { if (!asks.some(a => a.id === id)) el.remove(); });
  asks.forEach(a => { if (!have.has(a.id)) $('asks').append(askEl(a)); });
}
function askEl(a) {
  const sid = cur.id, el = h('section', { class: 'ask', 'data-id': a.id });
  const answer = body => attempt(async () => {
    el.querySelectorAll('button').forEach(b => { b.disabled = true; });
    try { await api(`sessions/${sid}/answer`, { request: a.id, ...body }); }
    catch (e) { el.querySelectorAll('button').forEach(b => { b.disabled = false; }); throw e; }
  })();
  const btn = (label, body, primary) => h('button', { class: 'btn' + (primary ? ' primary' : ''), type: 'button', onclick: () => answer(typeof body === 'function' ? body() : body) }, label);
  const no = h('input', { type: 'text', placeholder: 'Or tell Claude what to do instead', 'aria-label': 'Tell Claude what to do instead',
    onkeydown: e => { if (e.key === 'Enter' && no.value.trim()) { e.preventDefault(); answer({ allow: false, message: no.value }); } } });

  if (a.tool === 'AskUserQuestion' && Array.isArray(a.input.questions)) {
    const qs = a.input.questions.map((q, n) => {
      const other = h('input', { type: 'text', placeholder: 'Something else', 'aria-label': 'Something else' });
      const boxes = (q.options || []).map(o => h('input', { type: q.multiSelect ? 'checkbox' : 'radio', name: a.id + n, value: o.label, onchange: () => { if (!q.multiSelect) other.value = ''; } }));
      other.oninput = () => { if (!q.multiSelect && other.value) boxes.forEach(b => { b.checked = false; }); };
      return { q, get: () => [...boxes.filter(b => b.checked).map(b => b.value), other.value.trim()].filter(Boolean).join(', '),
        el: h('fieldset', {}, h('legend', {}, q.question), (q.options || []).map((o, i) => h('label', {}, boxes[i], h('span', {}, o.label, o.description && h('small', {}, o.description)))), other) };
    });
    el.append(...qs.map(x => x.el), h('div', { class: 'acts' },
      h('button', { class: 'btn primary', type: 'button', onclick: () => {
        if (qs.some(x => !x.get())) return toast('Answer each question first, or skip them.');
        answer({ allow: true, answers: Object.fromEntries(qs.map(x => [x.q.question, x.get()])) });
      } }, 'Send answer'), btn('Skip', { allow: false, message: 'I am skipping this question. Continue with your best judgment.' })));
    return el;
  }
  if (a.tool === 'ExitPlanMode') {
    el.append(h('h3', {}, 'Claude has a plan ready'), a.input.plan ? md(a.input.plan) : '',
      h('div', { class: 'acts' }, btn('Approve, accept edits', { allow: true, mode: 'acceptEdits' }, true), btn('Approve, ask before edits', { allow: true, mode: 'default' }),
        btn('Keep planning', () => ({ allow: false, message: no.value || 'Keep planning, do not start yet.' })), no));
    return el;
  }
  const [name, what] = toolLabel(a.tool, a.input);
  el.append(h('h3', {}, h('i', {}, 'Allow this? '), `${name}${what ? ': ' + what : ''}`), ...(a.reason ? [h('p', {}, String(a.reason))] : []), ...inputView(a.tool, a.input));
  const extra = a.suggestions.map((s, i) => {
    const where = { localSettings: ' in this project', projectSettings: ' in this project (shared)', userSettings: ' everywhere', session: ' this session' }[s.destination] || '';
    let label;
    if (s.type === 'addRules' && s.behavior === 'allow') label = 'Always allow ' + s.rules.map(r => r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName).join(', ') + where;
    else if (s.type === 'setMode' && MODES[s.mode]) label = `Allow and switch to “${MODES[s.mode]}”`;
    else if (s.type === 'addDirectories') label = 'Allow, with access to ' + s.directories.map(short).join(', ') + where;
    if (!label) return null;
    const b = btn(label.length > 90 ? label.slice(0, 88) + '…' : label, { allow: true, suggestion: i }); b.title = label; return b;
  });
  el.append(h('div', { class: 'acts' }, btn('Allow once', { allow: true }, true), ...extra.filter(Boolean), btn('Deny', () => ({ allow: false, message: no.value })), no));
  return el;
}

/* ---------- composer ---------- */
const text = $('text');
const draftKey = () => 'draft:' + (cur?.id || 'new');
function grow() { text.style.height = 'auto'; text.style.height = text.scrollHeight + 'px'; }
function options(sel, list, value) {
  const sig = JSON.stringify(list);
  if (sel.dataset.sig !== sig) { sel.dataset.sig = sig; sel.replaceChildren(...list.map(([v, l]) => h('option', { value: v }, l))); }
  if (sel.value !== value) sel.value = value;
}
let newOpts = store.get('new', { mode: 'default', model: '', effort: '' });
function drawControls() {
  const L = alive() ? cur.live : null, o = cur ? cur : newOpts;
  const mode = L ? L.mode : o.mode || 'default';
  options($('mode'), [...Object.entries(MODES), ...(MODES[mode] ? [] : [[mode, mode]])], mode);
  const list = models.map(m => [m.value, m.value === 'default' ? 'Default model' : m.displayName]);
  if (!models.some(m => m.value === 'default')) list.unshift(['', 'Default model']);
  let model = o.model || list[0][0];
  if (L) {
    model = (models.find(m => m.value === L.model) || models.find(m => m.resolvedModel === L.model && m.value !== 'default') || {}).value;
    if (!model) { model = L.model || list[0][0]; if (!list.some(x => x[0] === model)) list.push([model, model]); }
  }
  options($('model'), list, model);
  options($('effort'), [['', 'Default effort'], ...EFFORTS.map(e => [e, `${e[0].toUpperCase()}${e.slice(1)} effort`])], (L ? L.effort : o.effort) || '');
  $('effort').disabled = !!L; $('effort').title = L ? 'Effort is set when a session starts. Close the session to change it.' : '';
  const held = cur?.terminal && !L;
  $('banner').hidden = !held;
  if (held) $('banner').textContent = 'This session is open in a terminal, and new messages appear here live. Sending from here continues in a separate copy; to continue this one, exit it in the terminal first.';
  $('send').textContent = held ? 'Send to a copy' : L?.busy ? 'Queue' : cur ? 'Send' : 'Start chat';
  $('stop').hidden = !L?.busy;
  $('closechat').hidden = !L;
  text.placeholder = cur ? 'Message Claude, or type / for commands' : 'What should Claude do?';
}
function pick(key, control) {
  $(control).onchange = attempt(async e => {
    let v = e.target.value;
    if (alive()) {
      try { await api(`sessions/${cur.id}/set`, { [key]: v }); } finally { drawControls(); }
      return;
    }
    if (key === 'model' && v === 'default') v = '';
    if (cur) cur[key] = v; else { newOpts[key] = v; store.set('new', newOpts); }
  });
}
pick('mode', 'mode'); pick('model', 'model'); pick('effort', 'effort');

let sending = false;
const submit = attempt(async () => {
  const body = { text: text.value, images: images.map(({ type, data }) => ({ type, data })), uuid: crypto.randomUUID() };
  if (sending || (!body.text.trim() && !images.length)) return;
  if (/^\/(clear|new|reset)\b/.test(body.text.trim())) {
    text.value = ''; store.set(draftKey(), null);
    if (cur) $('cwd').value = short(cur.cwd);
    location.hash = '#/new'; return;
  }
  const key = draftKey(), me = cur;
  const o = me ? alive() ? {} : { mode: me.mode, model: me.model, effort: me.effort } : { ...newOpts, cwd: $('cwd').value.trim() };
  sending = true; $('send').disabled = true;
  try {
    let id = me?.id;
    if (!me) id = (await api('sessions', { ...o, ...body })).id;
    else if (me.terminal && !alive()) id = (await api(`sessions/${id}/fork`, { ...o, ...body })).id;
    else await api(`sessions/${id}/send`, { ...o, ...body });
    store.set(key, null);
    if (cur === me) { text.value = ''; images = []; drawThumbs(); grow(); hideSlash(); }
    if (id !== me?.id) { store.set('cwd', me ? me.cwd : $('cwd').value.trim()); await loadSessions(); if (cur === me) location.hash = '#/s/' + id; }
    else stick(true);
  } finally { sending = false; $('send').disabled = false; }
});
$('composer').onsubmit = e => { e.preventDefault(); submit(); };
const interrupt = attempt(() => api(`sessions/${cur.id}/stop`, {}));
$('stop').onclick = interrupt;
text.oninput = () => { grow(); store.set(draftKey(), text.value || null); drawSlash(); };
text.onkeydown = e => {
  if (!$('slash').hidden) {
    const rows = [...$('slash').children], at = rows.findIndex(r => r.getAttribute('aria-selected') === 'true');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); const to = (at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      rows.forEach((r, i) => r.setAttribute('aria-selected', i === to)); rows[to].scrollIntoView({ block: 'nearest' }); return;
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && rows[at].dataset.name !== text.value.slice(1))) { e.preventDefault(); rows[at].click(); return; }
    if (e.key === 'Escape') { e.stopPropagation(); hideSlash(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
};
function hideSlash() { $('slash').hidden = true; }
function drawSlash() {
  const m = /^\/([\w:-]*)$/.exec(text.value);
  const q = m?.[1].toLowerCase();
  const all = [{ name: 'clear', description: 'Start a new chat in this folder' }, ...commands];
  const hits = m ? all.filter(c => c.name.toLowerCase().includes(q)).sort((a, b) => b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q)).slice(0, 40) : [];
  $('slash').hidden = !hits.length;
  $('slash').replaceChildren(...hits.map((c, i) => h('div', { role: 'option', 'aria-selected': i === 0, 'data-name': c.name,
    onclick: () => { text.value = `/${c.name} `; text.focus(); hideSlash(); grow(); } }, h('b', {}, '/' + c.name), h('span', {}, c.description))));
}
/* images */
function addFiles(files) {
  for (const f of files) {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(f.type)) { toast('Only PNG, JPEG, GIF and WebP images can be attached.'); continue; }
    if (f.size > 5e6) { toast(`${f.name} is over 5 MB. Use a smaller image.`); continue; }
    const r = new FileReader();
    r.onload = () => { images.push({ type: f.type, data: r.result.split(',')[1], url: r.result }); drawThumbs(); };
    r.readAsDataURL(f);
  }
}
function drawThumbs() { $('thumbs').replaceChildren(...images.map((im, i) => h('button', { type: 'button', title: 'Remove image', 'aria-label': 'Remove image', onclick: () => { images.splice(i, 1); drawThumbs(); } }, h('img', { src: im.url, alt: '' })))); }
$('attach').onclick = () => $('file').click();
$('file').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
text.onpaste = e => { const f = [...e.clipboardData.files]; if (f.length) { e.preventDefault(); addFiles(f); } };
addEventListener('dragover', e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); $('composer').classList.add('drag'); } });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('composer').classList.remove('drag'); });
addEventListener('drop', e => { $('composer').classList.remove('drag'); if (e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files); } });

/* ---------- new chat ---------- */
let folderTimer, folderSeq = 0;
async function checkFolder() {
  const v = $('cwd').value.trim(), n = ++folderSeq;
  const d = await api('folders?q=' + encodeURIComponent(v)).catch(() => null);
  if (!d || n !== folderSeq) return;
  $('folders').replaceChildren(...d.folders.map(f => h('option', { value: short(f) })));
  $('cwdnote').textContent = !v ? 'Choose a folder.' : d.exists ? '' : "That folder doesn't exist yet.";
  $('cwdnote').classList.toggle('bad', !!v && !d.exists);
}
$('cwd').oninput = () => { clearTimeout(folderTimer); folderTimer = setTimeout(checkFolder, 120); };
function drawNew() {
  const seen = new Map();
  sessions.filter(s => !s.temp && s.cwd).forEach(s => seen.set(s.cwd, (seen.get(s.cwd) || 0) + 1));
  if (!$('cwd').value) $('cwd').value = store.get('cwd', '') && short(store.get('cwd', '')) || short([...seen.keys()][0] || home);
  $('recent').replaceChildren(...[...seen].slice(0, 7).map(([p, n]) => h('button', { type: 'button', onclick: () => { $('cwd').value = short(p); checkFolder(); text.focus(); } },
    h('b', {}, base(p)), h('span', {}, `${short(p)} · ${n} session${n === 1 ? '' : 's'}`))));
  checkFolder();
}

/* ---------- appearance ---------- */
const PARTS = { accent: 'Buttons and links', bg: 'Background', side: 'Sidebar', ink: 'Text', mine: 'Your messages' };
$('theme-presets').append(...[...Object.entries(Theme.PRESETS), ['custom', { name: 'Your colours' }]].map(([id, p]) =>
  h('button', { type: 'button', 'data-preset': id, onclick: () => { Theme.update({ preset: id }); drawTheme(); } }, h('i', {}), p.name)));
$('theme-custom').append(...Theme.KEYS.map(k => h('label', {}, PARTS[k], h('input', { type: 'color', 'data-part': k,
  oninput: e => { Theme.update({ preset: 'custom', custom: { ...Theme.colours(), [k]: e.target.value } }); drawTheme(); } }))));
function drawTheme() {
  const { preset, mode } = Theme.state, c = Theme.colours(), own = preset === 'custom';
  document.querySelectorAll('[data-mode]').forEach(b => { b.disabled = own; b.setAttribute('aria-pressed', !own && b.dataset.mode === mode); });
  document.querySelectorAll('[data-preset]').forEach(b => {
    const p = b.dataset.preset === 'custom' ? Theme.state.custom : Theme.PRESETS[b.dataset.preset][Theme.isDark() ? 'dark' : 'light'];
    b.hidden = !p;                  // "Your colours" appears once there are some
    if (!p) return;
    b.setAttribute('aria-pressed', b.dataset.preset === preset);
    b.firstChild.style.background = `linear-gradient(135deg, ${p.accent} 50%, ${p.mine} 50%)`;
  });
  document.querySelectorAll('[data-part]').forEach(i => { i.value = c[i.dataset.part]; });
  const weak = Object.entries({ 'the background': c.bg, 'the sidebar': c.side, 'your messages': c.mine }).filter(([, v]) => Theme.contrast(c.ink, v) < 4.5).map(([n]) => n);
  $('theme-note').textContent = weak.length ? `Text is hard to read on ${weak.join(' and ')}. Pick colours further apart.`
    : Theme.contrast(c.accent, c.bg) < 3 ? 'Links are hard to see on the background. Pick a stronger colour for buttons and links.' : '';
}
Theme.watch(drawTheme);
document.querySelectorAll('[data-mode]').forEach(b => { b.onclick = () => { Theme.update({ mode: b.dataset.mode }); drawTheme(); }; });
$('look').onclick = () => { document.body.classList.remove('menu'); drawTheme(); $('theme').showModal(); };
$('theme-done').onclick = () => $('theme').close();
$('theme-reset').onclick = () => { Theme.update({ preset: 'pine', mode: 'system', custom: null }); drawTheme(); };
$('theme').onclick = e => {         // a click outside the panel closes it
  const r = $('theme').getBoundingClientRect();
  if (e.target === $('theme') && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) $('theme').close();
};

/* ---------- navigation ---------- */
function route() {
  const id = /^#\/s\/([0-9a-f-]{36})$/.exec(location.hash)?.[1];
  if (id && cur?.id === id) return;
  cur?.es?.close();
  document.body.classList.remove('menu');
  $('items').replaceChildren(); $('stream').replaceChildren(); $('pending').replaceChildren(); $('status').replaceChildren(); $('asks').replaceChildren();
  $('earlier').hidden = true; $('jump').hidden = true; hideSlash();
  images = []; drawThumbs();
  cur = id ? { id, seen: new Set(), tools: new Map(), blocks: new Map(), live: null, start: 0 } : null;
  $('new').hidden = !!cur; $('chat').hidden = !cur;
  text.value = store.get(draftKey(), ''); grow();
  if (cur) { unread.delete(id); pinned = true; drawHead(); connect(); } else { drawHead(); drawNew(); }
  drawControls(); drawList(); drawTitle();
  if (matchMedia('(min-width: 821px)').matches) text.focus();
}
addEventListener('hashchange', route);
addEventListener('keydown', e => {
  if ($('theme').open) return;      // Esc closes the panel; it must not stop Claude
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); document.body.classList.add('menu'); $('search').focus(); $('search').select(); }
  else if (e.key === 'Escape' && document.body.classList.contains('menu')) document.body.classList.remove('menu');
  else if (e.key === 'Escape' && alive() && cur.live.busy && document.activeElement !== $('search')) interrupt();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && cur && unread.delete(cur.id)) drawList(); });
drawSeg(); drawNotify();
loadSessions().catch(e => toast(e.message)).finally(route);
setInterval(() => loadSessions().catch(() => {}), 3000);
