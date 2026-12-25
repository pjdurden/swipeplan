const app = document.querySelector('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, body) {
  const r = await fetch('/api' + path, body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : undefined);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Request failed (' + r.status + ')');
  return data;
}

const LABEL = { queued: 'Waiting for questions', 'writing questions': 'Writing questions', 'needs planning': 'Needs planning',
  planning: 'Planning', 'writing spec': 'Writing spec', 'spec ready': 'Spec ready', building: 'Building', reviewing: 'Reviewing',
  fixing: 'Applying fixes', 'reading reviews': 'Reading new reviews', 'in review': 'In review', 'ready to merge': 'Ready to merge', merged: 'Merged', failed: 'Needs a retry' };
const WORKING = ['writing questions', 'writing spec', 'building', 'reviewing', 'fixing', 'reading reviews'];
const status = (s) => `<span class="status ${s.replace(/ /g, '-')} ${WORKING.includes(s) ? 'working' : ''}"><i></i>${LABEL[s] || s}</span>`;
const showError = (e) => { app.querySelector('.err')?.remove(); app.insertAdjacentHTML('afterbegin', `<div class="err">${esc(e.message)}</div>`); };
const ICON = {
  no: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  yes: '<svg viewBox="0 0 24 24"><path d="M4.5 12.5l5 5L19.5 7"/></svg>',
};

// Re-check the server while an agent is working, and redraw when something changed.
let timer = null;
const stopWatching = () => { clearInterval(timer); timer = null; };
function watch(ms, load, signature, redraw) {
  stopWatching();
  let last = null;
  timer = setInterval(async () => {
    try {
      const data = await load();
      const sig = signature(data);
      if (last !== null && sig !== last) redraw(data);
      last = sig;
    } catch { /* the next tick tries again */ }
  }, ms);
}
const issueSig = (v) => [v.status, v.job?.status, v.answered, v.open, v.review?.findings.map((f) => f.answer + (f.result || '')).join()].join('|');
const watchIssue = (v, redraw) => watch(3000, () => api('/issues/' + v.number), issueSig, redraw);

// ---------- Planning list ----------

const listRows = (issues, target) => issues.map((i) => `
  <button class="row" data-n="${i.number}">
    <div class="main"><div class="t">${esc(i.title)}</div>
      <div class="meta"><span class="mono">${target === 'review' ? 'PR #' + i.pr.number : '#' + i.number}</span>${status(i.status)}</div></div>
    ${target === 'review' && i.open ? `<span class="badge">${i.open}</span>` : ''}
    ${target !== 'review' && i.status === 'planning' ? `<span class="pct">${Math.round(i.confidence * 100)}%</span>` : ''}
    <span class="chev">&rsaquo;</span>
  </button>`).join('');

function queueLine(s) {
  const active = s.issues.find((i) => i.number === s.queue.running);
  const text = active ? `Agent: ${LABEL[active.status].toLowerCase()} for #${active.number}${s.queue.waiting ? ` &middot; ${s.queue.waiting} waiting` : ''}`
    : s.syncError ? `Sync failed: ${esc(s.syncError)}` : `Agent idle &middot; looks for new work every ${s.intervalMinutes} min`;
  return `<span class="${active ? 'pulse' : ''}">${text}</span><span class="qbtns"><button id="settings">Settings</button><button id="sync">Sync now</button></span>`;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const todoParts = (t) => [t.cards && plural(t.cards, 'issue with questions', 'issues with questions'), t.findings && plural(t.findings, 'review finding', 'review findings'),
  t.specs && plural(t.specs, 'spec to approve', 'specs to approve'), t.merges && plural(t.merges, 'pull request to merge', 'pull requests to merge')].filter(Boolean);

// Everything waiting on you, answered in one sitting.
function inbox(t) {
  const parts = todoParts(t);
  if (!parts.length) return '';
  return `<div class="needs inbox"><b>Your turn</b><p>${parts.join(' &middot; ')}</p>
    <button class="btn primary wide" id="batch">Answer everything</button></div>`;
}

let batch = null; // { skip: Set of issue numbers put off for later } while in a batch session

async function batchNext() {
  onKey = null;
  stopWatching();
  window.scrollTo(0, 0);
  try {
    const item = await api('/next?skip=' + [...batch.skip].join(','));
    if (item.kind === 'cards') return deckView(item.issue);
    if (item.kind === 'findings') return findingView(item.issue, item.issue.review.findings.find((f) => !f.answer));
    if (item.kind === 'specs') return specView(item.issue);
    if (item.kind === 'merges') return reviewView(item.issue);
    doneView(item);
  } catch (e) { showError(e); }
}
const later = (v) => { batch.skip.add(v.number); batchNext(); };

function doneView(item) {
  const at = item.nextSync ? new Date(item.nextSync).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  app.innerHTML = `
    <div class="bar"><button id="back">&lsaquo; Issues</button><span class="mono">Batch</span><button hidden></button></div>
    <div class="wait">
      <b>All caught up</b>
      <p>${item.working.length ? 'The agent is working on what you decided. New questions and reviews will show up here.' : 'Nothing is waiting on you or the agent.'}
        ${at ? ` It next looks for new issues and reviews around ${at}.` : ''}${batch.skip.size ? ` You put ${plural(batch.skip.size, 'item', 'items')} off for later.` : ''}</p>
    </div>
    ${item.working.length ? `<div class="list" style="margin-top:26px">${item.working.map((w) => `<div class="row"><div class="main"><div class="t">${esc(w.title)}</div>
      <div class="meta"><span class="mono">#${w.number}</span>${status(w.status)}</div></div></div>`).join('')}</div>` : ''}
    <div id="more"></div>`;
  app.querySelector('#back').onclick = () => (location.hash = '#/');
  // While this screen is open, offer to continue as soon as something new is ready.
  const load = () => api('/next?skip=' + [...batch.skip].join(','));
  watch(5000, load, (d) => d.kind + JSON.stringify(d.working || ''), (d) => {
    if (d.kind === 'done') return doneView(d);
    app.querySelector('#more').innerHTML = '<div class="actions"><button class="btn primary" id="cont">New things are ready. Continue</button></div>';
    app.querySelector('#cont').onclick = batchNext;
  });
}

async function issuesView() {
  const s = await api('/issues');
  if (!s.configured) return setupView();
  const draw = (d) => {
    app.querySelector('#queue').innerHTML = queueLine(d);
    app.querySelector('#inbox').innerHTML = inbox(d.todo);
    const go = app.querySelector('#batch');
    if (go) go.onclick = () => (location.hash = '#/batch');
    app.querySelector('#list').innerHTML = d.issues.length ? `<div class="list">${listRows(d.issues)}</div>`
      : '<div class="empty"><b>No open issues</b>Add a feature with the + button, or open an issue on GitHub.</div>';
    app.querySelectorAll('.row').forEach((b) => (b.onclick = () => (location.hash = '#/issue/' + b.dataset.n)));
    app.querySelector('#settings').onclick = () => (location.hash = '#/settings');
    app.querySelector('#sync').onclick = async (e) => {
      e.target.textContent = 'Syncing…';
      try { draw(await api('/sync', {})); } catch (err) { showError(err); }
    };
  };
  app.innerHTML = `
    <div class="head"><div><div class="mono">${esc(s.repo)}</div><h1>Planning</h1></div>
      <button class="round" id="add" aria-label="Add feature">+</button></div>
    <div class="queue" id="queue"></div>
    <div id="inbox"></div>
    <div id="form"></div><div id="list"></div>`;
  draw(s);
  watch(4000, () => api('/issues'), (d) => JSON.stringify([d.queue, d.syncError, d.todo, d.issues.map((i) => [i.number, i.status, i.confidence])]), draw);
  app.querySelector('#add').onclick = () => {
    const f = app.querySelector('#form');
    if (f.firstChild) { f.innerHTML = ''; return; }
    f.innerHTML = `<form class="add">
      <input name="title" placeholder="What should it do?" maxlength="140" required autocomplete="off">
      <textarea name="body" rows="2" placeholder="Any detail (optional)"></textarea>
      <button class="btn primary wide">Create issue and plan it</button></form>`;
    f.querySelector('input').focus();
    f.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      e.target.querySelector('button').disabled = true;
      try {
        const v = await api('/issues', { title: fd.get('title'), body: fd.get('body') });
        location.hash = '#/issue/' + v.number;
      } catch (err) { showError(err); e.target.querySelector('button').disabled = false; }
    };
  };
}

// ---------- Setup ----------

// First run: which repo, which agent, and how often to look for new questions.
// Later: the same screen changes the agent and the interval.
async function setupView() {
  stopWatching();
  document.body.classList.add('detail'); // no tab bar until there is something behind the tabs
  const s = await api('/setup');
  const path = s.repoPath || (s.detected && s.detected.repoPath) || '';
  const guess = s.repo || (s.detected && s.detected.repo);
  const engine = s.engines[s.engine] ? s.engine : s.engines.codex ? 'codex' : 'claude';
  app.innerHTML = `
    <div class="head"><div><div class="mono">${s.configured ? 'Settings' : 'Welcome'}</div><h1>${s.configured ? 'Settings' : 'Set up SwipePlan'}</h1></div></div>
    <form class="setup">
      <label><span>Repo folder on this laptop</span>
        <input name="repoPath" value="${esc(path)}" placeholder="/Users/you/code/your-repo" autocomplete="off" autocapitalize="off" spellcheck="false" ${s.locked ? 'readonly' : ''} required>
        <small>${s.locked ? `Connected to ${esc(s.repo || path)}. One server handles one repo.` : guess ? `Looks like ${esc(guess)} on GitHub.` : 'A clone of your GitHub repo. Issues and pull requests are read from its origin.'}</small></label>
      <label><span>Agent that does the work</span>
        <div class="seg">${['claude', 'codex'].map((e) => `<label class="${s.engines[e] ? '' : 'off'}"><input type="radio" name="engine" value="${e}" ${e === engine ? 'checked' : ''} ${s.engines[e] ? '' : 'disabled'}>
          <b>${e === 'claude' ? 'Claude Code' : 'Codex'}</b><i>${s.engines[e] ? (e === 'codex' ? 'experimental' : 'installed') : 'not installed'}</i></label>`).join('')}</div></label>
      <label><span>Look for new questions every</span>
        <div class="mins"><input name="intervalMinutes" type="number" inputmode="numeric" min="1" max="1440" value="${s.configured ? s.intervalMinutes : 10}" required><em>minutes</em></div>
        <small>How often the agent checks for new issues and new reviews and writes the next round of questions. 10 is the default.</small></label>
      ${s.configured ? `<div class="notify"><span class="cap">Notifications</span><div id="push"></div></div>
      <label><span>Notification URL (optional)</span>
        <input name="ntfyUrl" value="${esc(s.ntfyUrl)}" placeholder="https://ntfy.sh/your-secret-topic" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false">
        <small>For ntfy or anything that accepts a plain POST. Works without HTTPS here. Sends counts only, no titles.</small></label>` : ''}
      <button class="btn primary wide">${s.configured ? 'Save' : 'Start'}</button>
      ${s.configured ? '<button type="button" class="btn wide" id="cancel" style="margin-top:10px">Cancel</button>' : ''}
    </form>`;
  const cancel = app.querySelector('#cancel');
  if (cancel) cancel.onclick = () => (location.hash = '#/');
  if (s.configured) pushView(s.ntfyUrl).catch(showError);
  app.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/setup', { repoPath: fd.get('repoPath'), engine: fd.get('engine'), intervalMinutes: Number(fd.get('intervalMinutes')),
        ...(s.configured ? { ntfyUrl: fd.get('ntfyUrl') } : {}) });
      if (location.hash === '#/' || !location.hash) route(); else location.hash = '#/';
    } catch (err) { showError(err); }
  };
}

// ---------- Notifications ----------

// Why this browser cannot get notifications, or null when it can.
function pushBlocked() {
  if (!isSecureContext) return 'This page is open over plain HTTP, and browsers only allow notifications over HTTPS. Open SwipePlan through an HTTPS address (with Tailscale: <code>tailscale serve 8791</code>), or use a notification URL below.'.replace('8791', location.port || '8791');
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) return Notification.permission === 'denied' ? 'Notifications are blocked for this site. Allow them in the browser’s site settings, then come back.' : null;
  return /iPhone|iPad/.test(navigator.userAgent) ? 'On an iPhone or iPad, first tap Share, then Add to Home Screen, and open SwipePlan from there.'
    : 'This browser does not support notifications. Use a notification URL below.';
}

async function pushView(savedUrl) {
  const box = app.querySelector('#push');
  const redraw = () => (box.isConnected ? pushView(savedUrl) : null);
  const blocked = pushBlocked();
  let reg = null, sub = null;
  if (!blocked) {
    await navigator.serviceWorker.register('/sw.js');
    reg = await navigator.serviceWorker.ready;
    sub = await reg.pushManager.getSubscription();
  }
  const info = await api('/push?endpoint=' + encodeURIComponent(sub ? sub.endpoint : ''));
  const on = !!sub && info.known;
  box.innerHTML = `<p>${blocked || (on ? 'On for this device.' : 'Get told when questions, reviews, specs or merges are waiting for you.')}</p>
    ${info.error ? `<p class="bad">Last notification failed: ${esc(info.error)}</p>` : ''}
    <div class="pair">${blocked ? '' : `<button type="button" class="btn" id="toggle">${on ? 'Turn off' : 'Turn on'}</button>`}
    ${on || savedUrl ? '<button type="button" class="btn" id="test">Send a test</button>' : ''}</div>`;
  const run = (id, fn) => {
    const b = box.querySelector(id);
    if (b) b.onclick = async () => { b.disabled = true; try { await fn(b); } catch (e) { b.disabled = false; showError(e); scrollTo(0, 0); } };
  };
  run('#toggle', async () => {
    if (on) {
      await api('/push/unsubscribe', { endpoint: sub.endpoint });
      await sub.unsubscribe();
      return redraw();
    }
    // Safari only asks when this is the first thing a tap does.
    if (await Notification.requestPermission() !== 'granted') return redraw();
    if (sub) await sub.unsubscribe(); // made for a server key that is gone
    const key = Uint8Array.from(atob(info.key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const fresh = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await api('/push/subscribe', fresh.toJSON());
    redraw();
  });
  run('#test', async (b) => {
    const r = await api('/push/test', {});
    if (r.errors.length) return redraw();
    b.textContent = r.sent ? 'Sent' : 'No device reached';
  });
}

// A tapped notification brings this page forward and tells it where to go.
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (!e.data?.open) return;
  const { hash } = new URL(e.data.open);
  if (location.hash === hash) route(); else location.hash = hash;
});

// ---------- Waiting on the agent ----------

const WAIT = {
  queued: ['Waiting for questions', 'The agent writes questions for new issues on its next pass. You can start it now.'],
  'writing questions': ['Writing questions', 'The agent is reading the issue and the code to find the decisions only you can make. This usually takes a minute or two.'],
  'writing spec': ['Writing the spec', 'You have answered enough. The agent is turning your decisions into a spec.'],
  building: ['Building', 'The agent is implementing the approved spec on its own branch. This can take several minutes.'],
  reviewing: ['Reviewing', 'Two reviewers are checking the pull request: one against your spec, one for code quality.'],
  fixing: ['Applying fixes', 'The agent is making the changes you asked for in review.'],
  'reading reviews': ['Reading new reviews', 'Someone else reviewed this pull request. The agent is turning their comments into questions for you.'],
};

function waitView(v, back, redraw) {
  const failed = v.status === 'failed';
  const [title, text] = failed ? ['That did not work', v.job.error] : WAIT[v.status] || [LABEL[v.status], ''];
  app.innerHTML = `
    <div class="bar"><button id="back">&lsaquo; ${back === '#/reviews' ? 'Reviews' : 'Issues'}</button><span class="mono">#${v.number}</span><button hidden></button></div>
    <div class="context">${esc(v.title)}</div>
    <div class="wait ${failed ? 'failed' : ''}">
      ${failed || v.status === 'queued' ? '' : '<div class="spinner"></div>'}
      <b>${esc(title)}</b><p>${esc(text)}</p>
      ${failed ? '<button class="btn primary" id="retry">Try again</button>' : ''}
      ${v.status === 'queued' ? '<button class="btn primary" id="plan">Write questions now</button>' : ''}
      ${v.spec && !failed ? '<button class="ghost" id="seespec">Read the spec meanwhile</button>' : ''}
    </div>`;
  app.querySelector('#back').onclick = () => (location.hash = back);
  const on = (id, fn) => { const el = app.querySelector(id); if (el) el.onclick = fn; };
  on('#retry', async () => { try { redraw(await api(`/issues/${v.number}/retry`, {})); } catch (e) { showError(e); } });
  on('#plan', async () => { try { redraw(await api(`/issues/${v.number}/plan`, {})); } catch (e) { showError(e); } });
  on('#seespec', () => { stopWatching(); specView(v, true); });
  if (!failed) watchIssue(v, redraw);
}

// ---------- Swipe cards ----------

// Wire up the swipe card on screen: drag, buttons and arrow keys all call onDir('yes' | 'no').
function mountSwipe(onDir) {
  const card = app.querySelector('#card');
  const tint = (dx) => {
    const p = Math.max(-1, Math.min(1, dx / 110));
    card.style.setProperty('--py', Math.max(0, p));
    card.style.setProperty('--pn', Math.max(0, -p));
  };
  let sent = false;
  const fly = (dir) => {
    if (sent) return;
    sent = true;
    tint(dir === 'yes' ? 200 : -200);
    card.style.transform = `translateX(${dir === 'yes' ? 130 : -130}vw) rotate(${dir === 'yes' ? 18 : -18}deg)`;
    setTimeout(() => onDir(dir), 190);
  };
  let startX = 0, dx = 0, dragging = false;
  card.onpointerdown = (e) => { dragging = true; startX = e.clientX; dx = 0; card.setPointerCapture(e.pointerId); card.style.transition = 'none'; };
  card.onpointermove = (e) => {
    if (!dragging) return;
    dx = e.clientX - startX;
    card.style.transform = `translateX(${dx}px) rotate(${dx / 24}deg)`;
    tint(dx);
  };
  card.onpointerup = card.onpointercancel = () => {
    if (!dragging) return;
    dragging = false;
    card.style.transition = '';
    if (Math.abs(dx) > 90) fly(dx > 0 ? 'yes' : 'no');
    else { card.style.transform = ''; tint(0); }
  };
  app.querySelector('#yes').onclick = () => fly('yes');
  app.querySelector('#no').onclick = () => fly('no');
  onKey = (e) => { if (e.key === 'ArrowRight') fly('yes'); if (e.key === 'ArrowLeft') fly('no'); };
}

function deckView(v) {
  const c = v.card;
  const send = (value) => act(v.number, 'answer', { card: c.id, v: value });
  const pct = Math.round(v.confidence * 100);
  const head = `
    <div class="bar"><button id="back">&lsaquo; Issues</button><span class="mono">#${v.number}</span>
      <button id="undo" ${v.answered ? '' : 'hidden'}>Undo</button></div>
    <div class="context">${esc(v.title)}</div>
    <div class="conf"><span class="mono">Enough to build</span><b>${pct}%</b></div>
    <div class="track"><i style="width:${pct}%"></i></div>`;

  if (c.type === 'yesno') {
    app.innerHTML = `${head}
      <div class="stage"><div class="card" id="card">
        <span class="verdict y">YES</span><span class="verdict n">NO</span>
        <span class="mono">Decision ${v.answered + 1}</span>
        <div class="q">${esc(c.q)}</div>
        <div class="why"><span class="mono">Why it matters</span>${esc(c.why)}</div></div></div>
      <div class="controls">
        <div class="ctl"><button class="circle no" id="no" aria-label="No">${ICON.no}</button><span>No</span></div>
        <button class="ghost" id="skip">You decide</button>
        <div class="ctl"><button class="circle yes" id="yes" aria-label="Yes">${ICON.yes}</button><span>Yes</span></div>
      </div>`;
    mountSwipe(send);
  } else {
    app.innerHTML = `${head}
      <div class="sheet">
        <span class="mono">Decision ${v.answered + 1} &middot; pick one</span>
        <div class="q">${esc(c.q)}</div>
        <div class="whytext">${esc(c.why)}</div>
        <div class="choices">${c.options.map((o, i) =>
          `<button class="choice c${i % 4}" data-v="${esc(o.v)}"><span class="key">${'ABCD'[i % 4]}</span>${esc(o.label)}</button>`).join('')}</div>
        <div class="center"><button class="ghost" id="skip">You decide</button></div>
      </div>`;
    app.querySelectorAll('.choice').forEach((b) => (b.onclick = () => send(b.dataset.v)));
  }
  app.querySelector('#back').onclick = () => (location.hash = '#/');
  if (batch) {
    app.insertAdjacentHTML('beforeend', '<div class="center"><button class="textlink" id="later">Skip this issue for now</button></div>');
    app.querySelector('#later').onclick = () => later(v);
  }
  app.querySelector('#skip').onclick = () => send('agent');
  app.querySelector('#undo').onclick = () => act(v.number, 'undo');
}

// ---------- Spec ----------

// Decision diagram: a straight spine of steps, a diamond at every decision,
// a thick edge to what was chosen and a dashed side branch to what was not.
function diagram(flow) {
  const wire = (cls, label) => `<div class="dg-wire ${cls || ''}">${label ? `<span>${esc(label)}</span>` : ''}</div>`;
  return `<div class="dg">${flow.map((n, i) => {
    const lead = i ? wire() : '';
    if (n.type === 'step') return `${lead}<div class="dg-step"><b>${esc(n.text)}</b></div>`;
    const fx = [n.step && '+ step: ' + n.step, ...n.files.map((f) => '+ file: ' + f),
      ...n.tests.map((t) => '+ test: ' + t), ...n.out.map((o) => '− cut: ' + o)].filter(Boolean);
    return `${lead}<div class="dg-fork ${n.by}">
        <div class="dg-dia"><span><small>${n.by === 'you' ? 'YOU' : 'AGENT'}</small>${esc(n.t || n.q)}</span></div>
        <div class="dg-side"><div class="dg-rej"><em>Not taken</em>${n.rejected.map((r) => `<s>${esc(r)}</s>`).join('')}</div></div></div>
      ${wire('take ' + n.by, '✓ ' + n.answer)}
      <div class="dg-out ${n.by}"><b>${esc(n.spec)}</b>${fx.map((x) => `<div>${esc(x)}</div>`).join('')}</div>`;
  }).join('')}</div>`;
}

// What one decision added to or cut from the change.
function effects(d) {
  const rows = [
    d.step && `<div><b>+ step</b><span>${esc(d.step)}</span></div>`,
    ...d.files.map((f) => `<div><b>+ file</b><code>${esc(f)}</code></div>`),
    ...d.tests.map((t) => `<div><b>+ test</b><span>${esc(t)}</span></div>`),
    ...d.out.map((o) => `<div class="minus"><b>&minus; cut</b><span>${esc(o)}</span></div>`),
  ].filter(Boolean);
  return rows.length ? `<div class="fx">${rows.join('')}</div>` : '';
}

const lines = (items, glyph, cls = '') => (items.length
  ? `<div class="lines ${cls}">${items.map((x) => `<div><span class="glyph">${glyph}</span><span>${x}</span></div>`).join('')}</div>`
  : '<div class="note" style="margin-top:0">Nothing listed.</div>');

function specView(v, readOnly) {
  const s = v.spec;
  const locked = v.approved || readOnly;
  const mine = s.decisions.filter((d) => d.by === 'you').length;
  const nodes = s.flow.filter((n) => n.type === 'decision');
  app.innerHTML = `<div class="spec">
    <div class="bar"><button id="back">&lsaquo; Issues</button><span class="mono">Spec &middot; #${v.number}</span><button hidden></button></div>
    ${status(v.status)}
    <h1>${esc(v.title)}</h1>
    <div class="tally">${esc(s.summary)}</div>
    <div class="tally" style="margin-top:6px">${s.decisions.length} decisions: ${mine} yours, ${s.decisions.length - mine} left to the agent</div>

    ${s.assumptions.length || s.risks.length ? `<h2>Check before you approve</h2>
      <div class="lines">${s.assumptions.map((x) => `<div><span class="tick warn">?</span><span>${esc(x)}<small>Assumption</small></span></div>`).join('')}
      ${s.risks.map((x) => `<div><span class="tick warn">!</span><span>${esc(x)}<small>Risk</small></span></div>`).join('')}</div>` : ''}

    <h2>Flow of the change</h2>
    <div class="legend"><span class="lg you">Your decision</span><span class="lg agent">Agent decision</span><span class="lg rej">Not taken</span></div>
    <div class="diagram">${diagram(s.flow)}</div>

    ${nodes.length ? `<h2>Decisions</h2>
    <div class="flow list">${nodes.map((n) => `<div class="dec ${n.by}"><div class="dcard">
      <div class="dtop"><span class="who ${n.by}">${n.by === 'you' ? 'You decided' : 'Agent decided'}</span>
        ${locked ? '' : `<button data-card="${esc(n.card)}">${n.by === 'you' ? 'Change' : 'Decide'}</button>`}</div>
      <div class="qq">${esc(n.q)}</div>
      <div class="branches"><span class="br on">${esc(n.answer)}</span>${n.rejected.map((r) => `<span class="br off">${esc(r)}</span>`).join('')}</div>
      <div class="a">${esc(n.spec)}</div>
      ${effects(n)}
    </div></div>`).join('')}</div>` : ''}

    <h2>Files touched</h2>${lines(s.files.map((f) => `<code>${esc(f)}</code>`), '~')}
    <h2>Test plan</h2>${lines(s.tests.map(esc), '&#9675;')}
    <h2>Out of scope</h2>${lines(s.out.map(esc), '&times;', 'out')}

    ${v.approved
      ? `<div class="actions"><button class="btn primary" id="toreview">${v.review ? 'Open review' : 'See build progress'}</button></div>`
      : readOnly ? '' : `<div class="actions">${batch ? '<button class="btn" id="later">Later</button>' : '<button class="btn" id="restart">Start over</button>'}<button class="btn primary" id="approve">Approve and build</button></div>`}
  </div>`;
  app.querySelector('#back').onclick = () => (location.hash = '#/');
  app.querySelectorAll('.dtop button').forEach((b) => (b.onclick = () => act(v.number, 'reopen', { card: b.dataset.card })));
  const on = (id, fn) => { const el = app.querySelector(id); if (el) el.onclick = fn; };
  on('#restart', () => act(v.number, 'restart'));
  on('#later', () => later(v));
  on('#approve', () => act(v.number, 'approve'));
  on('#toreview', () => (location.hash = '#/review/' + v.number));
}

function renderIssue(v) {
  onKey = null;
  stopWatching();
  window.scrollTo(0, 0);
  if (v.card) return deckView(v);
  if (v.spec && (v.approved || v.status === 'spec ready')) return specView(v);
  waitView(v, '#/', renderIssue);
}

async function act(number, action, body) {
  try { const v = await api(`/issues/${number}/${action}`, body || {}); if (batch) batchNext(); else renderIssue(v); }
  catch (e) { showError(e); }
}

// ---------- Reviews ----------

async function reviewsView() {
  const draw = (s) => {
    const built = s.issues.filter((i) => i.pr);
    app.innerHTML = `<div class="head"><div><div class="mono">${esc(s.repo || '')}</div><h1>Reviews</h1></div></div>
      ${built.length ? `<div class="list">${listRows(built, 'review')}</div>`
        : '<div class="empty"><b>Nothing to review</b>Approve a spec in Planning. Its pull request shows up here once the agent has built it.</div>'}`;
    app.querySelectorAll('.row').forEach((b) => (b.onclick = () => (location.hash = '#/review/' + b.dataset.n)));
  };
  draw(await api('/issues'));
  watch(4000, () => api('/issues'), (d) => JSON.stringify(d.issues.map((i) => [i.number, i.status, i.open, !!i.pr])), draw);
}

let answering = false; // true while stepping through the open findings as cards

async function actReview(number, action, body) {
  try { const v = await api(`/issues/${number}/${action}`, body || {}); if (batch) batchNext(); else renderReview(v); }
  catch (e) { showError(e); }
}

function renderReview(v) {
  onKey = null;
  stopWatching();
  window.scrollTo(0, 0);
  if (!v.review) return waitView(v, '#/reviews', renderReview);
  const open = v.review.findings.filter((f) => !f.answer);
  if (answering && open.length) return findingView(v, open[0]);
  answering = false;
  reviewView(v);
}

// One reviewer finding as a swipe card.
function findingView(v, f) {
  const all = v.review.findings;
  if (f.points || f.options) return longFindingView(v, f, all);
  app.innerHTML = `
    <div class="bar"><button id="back">&lsaquo; ${batch ? 'Issues' : 'Review'}</button><span class="mono">${all.length - v.review.open + 1} of ${all.length}</span><button hidden></button></div>
    <div class="context">${esc(v.title)}</div>
    <div class="stage"><div class="card" id="card">
      <span class="verdict y">${esc(f.yes)}</span><span class="verdict n">${esc(f.no)}</span>
      <span class="mono">${f.reviewer === 'human' ? 'Review by ' + esc(f.author) : f.reviewer === 'spec' ? 'Spec review' : 'Code review'} &middot; <span class="risk ${f.risk}">${f.risk} risk</span></span>
      <div class="q">${esc(f.q)}</div>
      <div class="why"><span class="mono">${f.reviewer === 'human' ? 'What they asked for' : 'What the reviewer found'}</span>${esc(f.detail)}<code class="where">${esc(f.where)}</code></div></div></div>
    <div class="controls">
      <div class="ctl"><button class="circle no" id="no" aria-label="${esc(f.no)}">${ICON.no}</button><span>${esc(f.no)}</span></div>
      <div class="ctl"><button class="circle yes" id="yes" aria-label="${esc(f.yes)}">${ICON.yes}</button><span>${esc(f.yes)}</span></div>
    </div>`;
  mountSwipe((dir) => actReview(v.number, 'finding', { id: f.id, v: dir }));
  app.querySelector('#back').onclick = () => { if (batch) return (location.hash = '#/'); answering = false; renderReview(v); };
}

// A finding too long for one card: a short explanation, then the ways to resolve it.
function longFindingView(v, f, all) {
  const human = f.reviewer === 'human';
  const options = f.options || [{ label: f.yes, does: '' }];
  app.innerHTML = `
    <div class="bar"><button id="back">&lsaquo; ${batch ? 'Issues' : 'Review'}</button><span class="mono">${all.length - v.review.open + 1} of ${all.length}</span><button hidden></button></div>
    <div class="context">${esc(v.title)}</div>
    <div class="sheet">
      <span class="mono">${human ? 'Review by ' + esc(f.author) : f.reviewer === 'spec' ? 'Spec review' : 'Code review'} &middot; <span class="risk ${f.risk}">${f.risk} risk</span></span>
      <div class="q">${esc(f.q)}</div>
      <span class="mono">In short</span>
      ${f.points ? `<ul class="points">${f.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : `<div class="whytext">${esc(f.detail)}</div>`}
      ${f.where ? `<code class="where">${esc(f.where)}</code>` : ''}
      ${f.original ? `<details class="orig"><summary>Read ${esc(f.author)}'s full review</summary><p>${esc(f.original)}</p></details>` : ''}
      <span class="mono pick">What do you want to do?</span>
      <div class="choices">${options.map((o, i) =>
        `<button class="choice c${i % 4}" data-v="${f.options ? 'o' + i : 'yes'}"><span class="key">${'ABCD'[i % 4]}</span><span>${esc(o.label)}${o.does ? `<small>${esc(o.does)}</small>` : ''}</span></button>`).join('')}
        <button class="choice leave" data-v="no"><span class="key">&times;</span><span>${esc(f.no)}<small>Change nothing</small></span></button></div>
    </div>`;
  app.querySelectorAll('.choice').forEach((b) => (b.onclick = () => {
    app.querySelectorAll('.choice').forEach((x) => (x.disabled = true));
    actReview(v.number, 'finding', { id: f.id, v: b.dataset.v });
  }));
  app.querySelector('#back').onclick = () => { if (batch) return (location.hash = '#/'); answering = false; renderReview(v); };
}

const MATCH_NOTE = { unproven: 'Built, but no test proves it', differs: 'Built differently from what you decided', missing: 'Not built', accepted: 'You accepted this as it is' };

// The whole review on one page, fastest things first.
function reviewView(v) {
  const r = v.review;
  const failed = v.status === 'failed';
  const fixing = v.status === 'fixing' || r.findings.some((f) => f.answer === 'yes' && !f.result);
  const proven = r.match.filter((m) => m.state === 'proven').length;
  const biggest = Math.max(1, ...r.chapters.flatMap((c) => c.files.map((f) => f.add + f.del)));
  const tick = (ok) => `<span class="tick ${ok ? 'ok' : 'warn'}">${ok ? '&#10003;' : '!'}</span>`;
  const done = r.findings.filter((f) => f.answer);
  const who = (f) => (f.reviewer === 'human' ? `${esc(f.author)}: ` : '');
  const outcome = (f) => who(f) + (f.answer === 'no' ? `${esc(f.no)}: ${esc(f.q)}`
    : f.result ? `${f.fixed ? 'Changed' : 'Could not change'}: ${esc(f.result)}` : `Changing now: ${esc(f.q)}`);
  const canMerge = !r.open && !fixing && !failed && v.status !== 'merged';
  app.innerHTML = `<div class="spec">
    <div class="bar"><button id="back">&lsaquo; Reviews</button><span class="mono">PR #${r.pr.number}</span>
      ${r.pr.url ? `<button id="gh">GitHub &#8599;</button>` : '<button hidden></button>'}</div>
    ${status(v.status)}
    <h1>${esc(v.title)}</h1>
    <div class="tally"><span class="plus">+${r.pr.add}</span> <span class="minus">&minus;${r.pr.del}</span> &middot; ${r.pr.files} files</div>
    ${r.summary ? `<div class="tally" style="margin-top:6px">${esc(r.summary)}</div>` : ''}

    ${failed ? `<div class="needs"><b>A fix did not go through</b><p>${esc(v.job.error)}</p><button class="btn primary wide" id="retry">Try again</button></div>`
      : r.open ? `<div class="needs"><b>${r.open} ${r.open === 1 ? 'thing needs' : 'things need'} you</b>
        <p>From the two agent reviewers and anyone else who reviewed the pull request.</p>
        <button class="btn primary wide" id="start">Answer ${r.open === 1 ? 'it' : 'them'}</button></div>`
      : fixing ? `<div class="needs"><b>Applying your fixes</b><p>The agent is changing the code as you asked. Merge unlocks when it is done.</p></div>`
      : `<div class="needs clear"><b>${v.status === 'merged' ? 'Merged' : 'Nothing left to decide'}</b>
        <p>${v.status === 'merged' ? 'This change is in.' : r.findings.length ? 'Every finding is settled.' : 'The reviewers raised nothing that needs you.'}</p></div>`}
    ${done.length ? `<div class="lines">${done.map((f) => `<div>${f.answer === 'yes' && !f.result ? '<span class="tick spin"></span>' : tick(f.answer === 'no' || f.fixed)}<span>${outcome(f)}</span></div>`).join('')}</div>` : ''}

    <h2>Does it match the spec? <em>${proven} of ${r.match.length} proven</em></h2>
    <div class="lines">${r.match.map((m) => `<div>${tick(m.state === 'proven' || m.state === 'accepted')}
        <span>${esc(m.text)}${m.state === 'proven' && !m.note ? '' : `<small>${esc(m.note || MATCH_NOTE[m.state] || '')}</small>`}</span>
        <span class="who ${m.by}">${m.by === 'you' ? 'YOU' : 'AGENT'}</span></div>`).join('')}
      ${r.scope.map((x) => `<div>${tick(x.ok)}<span>${esc(x.text)}</span></div>`).join('')}</div>

    <h2>Proof it works</h2>
    ${r.evidence.length ? `<div class="lines">${r.evidence.map((e) => `<div>${tick(e.ok)}<span>${esc(e.text)}<small>${esc(e.detail)}</small></span></div>`).join('')}</div>`
      : '<div class="note" style="margin-top:0">The reviewer reported no checks.</div>'}

    <h2>What changed, in reading order</h2>
    ${r.chapters.map((c, i) => `<div class="chap r-${esc(String(c.read).toLowerCase())}">
      <div class="chead"><span class="num">${i + 1}</span><div><b>${esc(c.title)}</b><p>${esc(c.summary)}</p></div><span class="read">${esc(c.read)}</span></div>
      ${c.files.map((f) => `<div class="file"><code>${esc(f.path)}</code><span class="sz"><span class="plus">+${f.add}</span> <span class="minus">&minus;${f.del}</span></span>
        <i style="width:${Math.max(4, Math.round((f.add + f.del) / biggest * 100))}%"></i></div>`).join('')}</div>`).join('')}

    ${r.minor.length ? `<h2>Not worth your time <em>${r.minor.length} small things</em></h2>${lines(r.minor.map(esc), '&middot;', 'out')}` : ''}

    ${v.status === 'merged' ? '' : `<div class="actions">${batch ? '<button class="btn" id="later">Later</button>' : ''}<button class="btn primary" id="merge" ${canMerge ? '' : 'disabled'}>${r.open ? `Merge (answer ${r.open} first)` : fixing ? 'Merge (fixes in progress)' : 'Merge'}</button></div>`}
  </div>`;
  app.querySelector('#back').onclick = () => (location.hash = '#/reviews');
  const on = (id, fn) => { const el = app.querySelector(id); if (el) el.onclick = fn; };
  on('#gh', () => window.open(r.pr.url, '_blank', 'noopener'));
  on('#start', () => { answering = true; renderReview(v); });
  on('#retry', () => actReview(v.number, 'retry'));
  on('#later', () => later(v));
  on('#merge', (e) => { e.target.disabled = true; e.target.textContent = 'Merging…'; actReview(v.number, 'merge'); });
  if (!batch && (fixing || WORKING.includes(v.status)) && !failed) watchIssue(v, renderReview);
}

// ---------- Routing ----------

let onKey = null;
addEventListener('keydown', (e) => onKey && onKey(e));

async function route() {
  onKey = null;
  stopWatching();
  answering = false;
  batch = null;
  const h = location.hash || '#/';
  const m = /^#\/issue\/(\d+)$/.exec(h);
  const rv = /^#\/review\/(\d+)$/.exec(h);
  document.body.classList.toggle('detail', !!(m || rv) || h === '#/batch');
  document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', (a.dataset.tab === 'reviews') === (h === '#/reviews')));
  try {
    if (h === '#/batch') { batch = { skip: new Set() }; await batchNext(); }
    else if (m) renderIssue(await api('/issues/' + m[1]));
    else if (rv) renderReview(await api('/issues/' + rv[1]));
    else if (h === '#/settings') await setupView();
    else if (h === '#/reviews') await reviewsView();
    else await issuesView();
  } catch (e) { app.innerHTML = ''; showError(e); }
}
addEventListener('hashchange', route);
route();
