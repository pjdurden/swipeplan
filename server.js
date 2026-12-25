// SwipePlan server. No dependencies: `node server.js`.
// Runs on the laptop next to a clone of the repo; open the printed URL on a
// phone or on this machine. Configure the repo in data/config.json.
if (['install-service', 'uninstall-service'].includes(process.argv[2])) {
  require('./lib/service').cli(process.argv.slice(2));
  return;
}
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { DATA, config, writeConfig, state, save, log, configured, findIssue } = require('./lib/store');
const deck = require('./lib/deck');
const pipeline = require('./lib/pipeline');
const { host } = require('./lib/github');
const push = require('./lib/push');
const notify = require('./lib/notify');

const PORT = Number(process.env.PORT) || 8791;
const PUBLIC = path.join(__dirname, 'public');
const KEYFILE = path.join(DATA, 'key');
if (!fs.existsSync(KEYFILE)) fs.writeFileSync(KEYFILE, crypto.randomBytes(12).toString('hex'), { mode: 0o600 });
const KEY = fs.readFileSync(KEYFILE, 'utf8').trim();

const WORKING = { questions: 'writing questions', spec: 'writing spec', implement: 'building', review: 'reviewing', fix: 'fixing', feedback: 'reading reviews' };
const openFindings = (i) => (i.review ? i.review.findings.filter((f) => !f.answer).length : 0);

function status(i) {
  if (i.merged) return 'merged';
  if (i.job) return i.job.status === 'failed' ? 'failed' : WORKING[i.job.type];
  if (!i.deck) return 'queued';
  if (!i.spec) return deck.nextCard(i) ? (i.answers.length ? 'planning' : 'needs planning') : 'writing spec';
  if (!i.approved) return 'spec ready';
  if (!i.pr) return 'building';
  if (!i.review) return 'reviewing';
  return openFindings(i) ? 'in review' : 'ready to merge';
}

function reviewView(i) {
  const r = i.review;
  const byCard = (card) => r.findings.find((f) => f.card === card && f.answer);
  const listed = new Set(r.chapters.flatMap((c) => c.files));
  const rest = Object.keys(r.sizes).filter((f) => !listed.has(f));
  const chapters = [...r.chapters, ...(rest.length ? [{ title: 'Other files', read: 'Skim', summary: 'Changed files the reviewer did not group.', files: rest }] : [])]
    .map((c) => ({ ...c, files: c.files.filter((f) => r.sizes[f]).map((f) => ({ path: f, ...r.sizes[f] })) }))
    .filter((c) => c.files.length);
  const all = Object.values(r.sizes);
  return {
    open: openFindings(i),
    pr: { ...i.pr, add: all.reduce((n, f) => n + f.add, 0), del: all.reduce((n, f) => n + f.del, 0), files: all.length },
    match: r.match.map((m) => {
      const f = m.state === 'proven' ? null : byCard(m.card);
      if (f && f.answer === 'no') return { ...m, state: 'accepted', note: 'You accepted this as it is' };
      if (f && f.fixed) return { ...m, state: 'proven', note: 'Fixed after review' };
      return m;
    }),
    scope: r.scope, evidence: r.evidence, minor: r.minor, chapters,
    findings: r.findings.map(({ fix, ...f }) => f),
    summary: i.build ? i.build.summary : '',
  };
}

function view(i, full) {
  const s = status(i);
  const v = { number: i.number, title: i.title, status: s, url: i.url || null,
    confidence: Math.min(1, deck.confidence(i) / deck.THRESHOLD), answered: i.answers.length,
    open: openFindings(i), pr: i.pr ? { number: i.pr.number, url: i.pr.url } : null,
    job: i.job ? { type: i.job.type, status: i.job.status, error: i.job.error || null, startedAt: i.job.startedAt || null } : null };
  if (!full) return v;
  v.body = i.body;
  v.syncError = i.syncError || null;
  const card = i.deck && !i.spec && !i.job ? deck.nextCard(i) : null;
  if (card) v.card = { id: card.id, type: card.type, q: card.q, why: card.why, options: card.options.map((o) => ({ v: o.v, label: o.label })) };
  if (i.spec) v.spec = i.spec;
  if (i.review) v.review = reviewView(i);
  v.approved = !!i.approved;
  return v;
}

// Everything waiting on the owner, in the order a batch session walks it:
// planning questions, review findings, specs to approve, pull requests to merge.
function waiting(skip = new Set()) {
  const live = state.issues.filter((i) => !i.closed && !i.merged && !skip.has(i.number));
  return {
    cards: live.filter((i) => !i.job && i.deck && !i.spec && deck.nextCard(i)).sort((a, b) => (b.answers.length > 0) - (a.answers.length > 0)),
    findings: live.filter((i) => i.review && openFindings(i)),
    specs: live.filter((i) => i.spec && !i.approved && !i.job),
    merges: live.filter((i) => status(i) === 'ready to merge'),
  };
}

function nextItem(skip) {
  const w = waiting(skip);
  for (const kind of ['cards', 'findings', 'specs', 'merges']) if (w[kind][0]) return { kind, issue: view(w[kind][0], true) };
  return { kind: 'done', nextSync: pipeline.queueInfo().nextSync,
    working: state.issues.filter((i) => pipeline.busy(i)).map((i) => ({ number: i.number, title: i.title, status: status(i) })) };
}

const fail = (msg) => { throw new Error(msg); };

// ---------- Setup: which repo, which agent, how often to look for new work ----------

const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const installed = (cmd) => { try { sh('which', [cmd]); return true; } catch { return false; } };

// The git repo at (or above) a folder, and its GitHub "owner/name" if it has one.
function detectRepo(dir) {
  try {
    const repoPath = sh('git', ['-C', dir, 'rev-parse', '--show-toplevel']);
    let url = '';
    try { url = sh('git', ['-C', repoPath, 'remote', 'get-url', 'origin']); } catch { /* no origin */ }
    const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
    return { repoPath, repo: m ? m[1] : null };
  } catch { return null; }
}

function setupInfo() {
  return { configured: configured(), repo: config.repo, repoPath: config.repoPath, mode: config.mode, engine: config.engine,
    intervalMinutes: config.intervalMinutes, ntfyUrl: config.ntfyUrl || '', locked: state.issues.length > 0,
    engines: { claude: installed('claude'), codex: installed('codex') },
    detected: configured() ? null : detectRepo(process.cwd()) };
}

function applySetup(input) {
  const changes = {};
  const minutes = Math.round(Number(input.intervalMinutes ?? config.intervalMinutes));
  if (!(minutes >= 1 && minutes <= 1440)) fail('Minutes must be a number from 1 to 1440');
  changes.intervalMinutes = minutes;
  if (input.ntfyUrl !== undefined) changes.ntfyUrl = notify.parseUrl(input.ntfyUrl);
  const engine = input.engine || config.engine;
  if (!['claude', 'codex'].includes(engine)) fail('The agent must be claude or codex');
  if (!installed(engine)) fail(`The ${engine} command is not installed on this laptop`);
  changes.engine = engine;
  const wanted = input.repoPath ? String(input.repoPath).trim().replace(/^~(?=\/|$)/, os.homedir()) : null;
  if (wanted && wanted !== config.repoPath) {
    if (state.issues.length) fail('This server already holds work for its current repo. One server handles one repo.');
    const found = detectRepo(wanted) || fail('That folder is not a git repository on this laptop');
    if (config.mode !== 'local' && !found.repo) fail('That repository has no GitHub "origin" remote');
    changes.repoPath = found.repoPath;
    if (found.repo) changes.repo = found.repo;
  }
  if (!wanted && !configured()) fail('Give the folder of the repo on this laptop');
  writeConfig(changes);
  log({ kind: 'setup', repo: config.repo, engine: config.engine, intervalMinutes: config.intervalMinutes });
  pipeline.schedule();
}
const idle = (i) => pipeline.busy(i) && fail('The agent is working on this issue. Try again when it finishes.');

const actions = {
  answer(i, body) {
    idle(i);
    const card = i.deck && !i.spec ? deck.nextCard(i) : null;
    if (!card || card.id !== body.card) fail('That question is no longer open');
    const by = body.v === 'agent' ? 'agent' : 'you';
    const v = body.v === 'agent' ? card.default : body.v;
    const opt = card.options.find((o) => o.v === v) || fail('Unknown answer');
    i.answers.push({ card: card.id, v, by, at: new Date().toISOString() });
    i.ask = i.ask.filter((id) => id !== card.id);
    log({ issue: i.number, kind: 'answer', question: card.q, answer: opt.label, means: opt.spec, by });
    pipeline.syncIssueLog(i);
  },
  undo(i) {
    idle(i);
    if (i.approved) fail('The spec is already approved');
    const a = i.answers.pop();
    i.spec = null;
    if (a) { log({ issue: i.number, kind: 'undo', card: a.card }); pipeline.syncIssueLog(i); }
  },
  // Re-decide one card. Later answers are dropped because they may depend on it.
  reopen(i, body) {
    idle(i);
    if (i.approved) fail('The spec is already approved');
    if (!deck.findCard(i, body.card)) fail('Unknown decision');
    const at = i.answers.findIndex((a) => a.card === body.card);
    if (at >= 0) i.answers.length = at;
    if (!i.ask.includes(body.card)) i.ask.push(body.card);
    i.spec = null;
    log({ issue: i.number, kind: 'reopen', card: body.card });
    pipeline.syncIssueLog(i);
  },
  approve(i) {
    idle(i);
    if (!i.spec || i.approved) fail('There is no spec waiting for approval');
    i.approved = true;
    i.approvedAt = new Date().toISOString();
    log({ issue: i.number, kind: 'approve', summary: i.spec.summary });
    pipeline.postSpec(i);
  },
  restart(i) {
    idle(i);
    if (i.approved) fail('The spec is already approved');
    i.answers = [];
    i.ask = [];
    i.spec = null;
    log({ issue: i.number, kind: 'restart' });
    pipeline.syncIssueLog(i);
  },
  plan(i) {
    if (i.deck || i.job) fail('Questions already exist for this issue');
    pipeline.enqueue(i, 'questions', null, true);
  },
  retry(i) {
    if (!i.job || i.job.status !== 'failed') fail('Nothing to retry');
    const { type, extra } = i.job;
    i.job = null;
    pipeline.enqueue(i, type, extra, true);
  },
  finding(i, body) {
    if (!i.review || i.merged) fail('This review is closed');
    const f = i.review.findings.find((x) => x.id === body.id) || fail('Unknown finding');
    if (f.answer) fail('That finding is already answered');
    const pick = f.options && /^o\d$/.test(body.v) ? f.options[+body.v[1]] : null;
    if (pick) Object.assign(f, { yes: pick.label, fix: pick.fix, choice: pick.label });
    else if (body.v !== 'no' && (body.v !== 'yes' || f.options)) fail('Pick one of the options');
    f.answer = body.v === 'no' ? 'no' : 'yes';
    f.at = new Date().toISOString();
    log({ issue: i.number, kind: 'review', pr: i.pr.number, reviewer: f.reviewer, finding: f.q, decision: f.answer === 'yes' ? f.yes : f.no });
    pipeline.syncPrLog(i);
  },
  async merge(i) {
    idle(i);
    if (!i.review || i.merged || i.job) fail('This pull request is not ready to merge');
    if (openFindings(i)) fail('Answer the open review questions first');
    await pipeline.merge(i);
  },
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('Bad JSON')); } });
    req.on('error', reject);
  });
}

const json = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
};

// Notifications: this browser's subscription, and a test message.
const pushActions = {
  subscribe: (body) => push.subscribe(body),
  unsubscribe: (body) => push.unsubscribe(body.endpoint),
  test: () => notify.test(),
};
const pushInfo = (endpoint) => ({ key: push.publicKey(), known: !!endpoint && push.knows(endpoint), error: state.notifyError || null });

async function api(req, res, parts, query) {
  if (parts[0] === 'sync' && req.method === 'POST') { await pipeline.tick(); parts = ['issues']; req.method = 'GET'; }
  if (parts[0] === 'setup' && req.method === 'GET') return json(res, 200, setupInfo());
  if (parts[0] === 'setup' && req.method === 'POST') { applySetup(await readBody(req)); return json(res, 200, setupInfo()); }
  if (parts[0] === 'push' && parts.length === 1 && req.method === 'GET') return json(res, 200, pushInfo(query.get('endpoint')));
  if (parts[0] === 'push' && parts.length === 2 && req.method === 'POST' && Object.hasOwn(pushActions, parts[1])) {
    return json(res, 200, (await pushActions[parts[1]](await readBody(req))) || {});
  }
  if (parts[0] === 'next' && req.method === 'GET') return json(res, 200, nextItem(new Set(String(query.get('skip') || '').split(',').map(Number))));
  if (parts[0] !== 'issues') return json(res, 404, { error: 'Not found' });
  if (parts.length === 1 && req.method === 'GET') {
    return json(res, 200, {
      configured: configured(), repo: config.mode === 'local' ? `${path.basename(config.repoPath || '')} (local test repo)` : config.repo,
      engine: config.engine, intervalMinutes: config.intervalMinutes, lastSync: state.lastSync, syncError: state.syncError || null,
      todo: Object.fromEntries(Object.entries(waiting()).map(([k, list]) => [k, k === 'findings' ? list.reduce((n, i) => n + openFindings(i), 0) : list.length])),
      queue: pipeline.queueInfo(), issues: state.issues.filter((i) => !i.closed).map((i) => view(i)),
    });
  }
  if (parts.length === 1 && req.method === 'POST') {
    if (!configured()) fail('Connect a repo first');
    const body = await readBody(req);
    const title = String(body.title || '').trim().slice(0, 140) || fail('Give the feature a title');
    const created = await host().createIssue(title, String(body.body || '').slice(0, 4000));
    const issue = pipeline.blank(created);
    state.issues.unshift(issue);
    log({ issue: issue.number, kind: 'create', title });
    pipeline.enqueue(issue, 'questions', null, true);
    return json(res, 200, view(issue, true));
  }
  const issue = findIssue(parts[1]);
  if (!issue) return json(res, 404, { error: 'No such issue' });
  if (parts.length === 2 && req.method === 'GET') return json(res, 200, view(issue, true));
  if (parts.length === 3 && req.method === 'POST' && Object.hasOwn(actions, parts[2])) {
    await actions[parts[2]](issue, await readBody(req));
    pipeline.advance(issue);
    notify.seen(issue.number);
    save();
    return json(res, 200, view(issue, true));
  }
  return json(res, 404, { error: 'Not found' });
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

function authed(req) {
  const m = /(?:^|;\s*)sp_key=([a-f0-9]+)/.exec(req.headers.cookie || '');
  return !!m && m[1].length === KEY.length && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(KEY));
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('k') === KEY) {
      res.writeHead(302, { 'set-cookie': `sp_key=${KEY}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`, location: '/' });
      return res.end();
    }
    // The icon is fetched without the cookie when the app is added to a home screen.
    if (!authed(req) && url.pathname !== '/icon.png') {
      res.writeHead(401, { 'content-type': 'text/plain' });
      return res.end('Open the link printed by the SwipePlan server (it contains the access key).');
    }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url.pathname.slice(5).split('/').filter(Boolean), url.searchParams);
    if (url.pathname === '/manifest.json') {
      // An app on an iPhone home screen does not share Safari's cookies, so its start address carries the key.
      // Only a browser that already has the key gets this far.
      return json(res, 200, { name: 'SwipePlan', short_name: 'SwipePlan', id: '/', start_url: `/?k=${KEY}`, scope: '/', display: 'standalone',
        background_color: '#0a0a0b', theme_color: '#0a0a0b', icons: [{ src: '/icon.png', sizes: '512x512', type: 'image/png' }] });
    }
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.join(PUBLIC, rel);
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    json(res, 400, { error: e.message });
  }
}).on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Is SwipePlan already running?` : e.message);
  process.exit(1);
}).listen(PORT, '0.0.0.0', () => {
  // Optional one-shot setup from the command line: --repo-path DIR --interval MINUTES --engine claude|codex
  const flag = (name) => { const at = process.argv.indexOf('--' + name); return at > 0 ? process.argv[at + 1] : undefined; };
  if (flag('repo-path') || flag('interval') || flag('engine')) {
    try { applySetup({ repoPath: flag('repo-path'), intervalMinutes: flag('interval'), engine: flag('engine') }); }
    catch (e) { console.error('Setup failed: ' + e.message); process.exit(1); }
  }
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter((n) => n && n.family === 'IPv4' && !n.internal).map((n) => n.address);
  console.log(configured() ? `SwipePlan is running for ${config.mode === 'local' ? config.repoPath + ' (local mode)' : config.repo}.`
    : 'SwipePlan is running. Open the link below to connect a repo.');
  console.log(`  This laptop: http://localhost:${PORT}/?k=${KEY}`);
  for (const ip of ips) console.log(`  Phone:       http://${ip}:${PORT}/?k=${KEY}`);
  notify.start(waiting);
  pipeline.onSettled(notify.check);
  pipeline.start();
});
