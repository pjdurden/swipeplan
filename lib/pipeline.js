// The work the laptop does on its own: sync issues on a schedule, generate
// question decks in bulk, write specs, implement, review, fix. One agent job
// runs at a time; everything else waits in the queue.
const path = require('path');
const { DATA, config, state, save, log, configured, findIssue } = require('./store');
const deck = require('./deck');
const engine = require('./engine');
const P = require('./prompts');
const C = require('./comments');
const { host, git } = require('./github');

const now = () => new Date().toISOString();
const queue = [];
let running = null;
let settled = () => {}; // called after each job and each scheduled pass
const onSettled = (fn) => { settled = fn; };

const busy = (issue) => !!issue.job && issue.job.status !== 'failed';

function enqueue(issue, type, extra, front) {
  if (busy(issue)) return;
  issue.job = { type, extra: extra || null, status: 'queued', queuedAt: now() };
  if (front) queue.unshift(issue.number); else queue.push(issue.number);
  save();
  setImmediate(pump);
}

async function pump() {
  if (running !== null) return;
  const number = queue.shift();
  if (number === undefined) return;
  const issue = findIssue(number);
  if (!issue || !issue.job || issue.job.status !== 'queued') return pump();
  running = number;
  const { type, extra } = issue.job;
  issue.job.status = 'running';
  issue.job.startedAt = now();
  save();
  try {
    await handlers[type](issue, extra);
    issue.job = null;
    log({ issue: number, kind: 'job', type, ok: true });
  } catch (e) {
    issue.job = { type, extra, status: 'failed', error: e.message };
    log({ issue: number, kind: 'job', type, ok: false, error: e.message });
  }
  running = null;
  advance(issue);
  save();
  settled();
  pump();
}

// Move an issue to its next automatic step, if it has one.
function advance(issue) {
  if (busy(issue) || issue.job || issue.merged) return;
  if (issue.deck && !issue.spec && !deck.nextCard(issue)) return enqueue(issue, 'spec', null, true);
  if (issue.approved && !issue.pr) return enqueue(issue, 'implement', null, true);
  if (issue.pr && !issue.review) return enqueue(issue, 'review', null, true);
  const fix = issue.review && issue.review.findings.find((f) => f.answer === 'yes' && !f.result);
  if (fix) enqueue(issue, 'fix', { id: fix.id }, true);
}

async function ask(role, prompt, cwd) {
  const r = await engine.run({ ...role, prompt, cwd });
  log({ kind: 'agent', mode: role.mode, cost: r.cost, ms: r.ms });
  return r.output;
}

async function commitAll(worktree, message) {
  if (!(await git(worktree, 'status', '--porcelain')).trim()) return;
  await git(worktree, 'add', '-A');
  await git(worktree, 'commit', '-m', message, '--quiet');
}

async function sizes(work) {
  const out = await git(work.wt, 'diff', '--numstat', `${work.base}...HEAD`);
  const map = {};
  for (const line of out.trim().split('\n').filter(Boolean)) {
    const [add, del, file] = line.split('\t');
    map[file] = { add: Number(add) || 0, del: Number(del) || 0 };
  }
  return map;
}

// Normalise one finding, whoever raised it.
const tidy = (f, reviewer) => ({ reviewer, card: f.card ? deck.slug(f.card) : null,
  q: deck.str(f.q, 120), detail: deck.str(f.detail, 260), where: deck.str(f.where, 160),
  risk: f.risk === 'high' ? 'high' : 'low', yes: deck.str(f.yes, 14) || 'Fix it', no: deck.str(f.no, 14) || 'Leave it',
  fix: deck.str(f.fix, 1200), answer: null, at: null, result: null, fixed: false, ...longer(f) });

// A long finding carries a plain-language summary and a few ways to resolve it.
function longer(f) {
  const points = (Array.isArray(f.points) ? f.points : []).map((p) => deck.str(p, 170)).filter(Boolean).slice(0, 4);
  const options = (Array.isArray(f.options) ? f.options : [])
    .map((o) => ({ label: deck.str(o && o.label, 40), does: deck.str(o && o.does, 140), fix: deck.str(o && o.fix, 1200) }))
    .filter((o) => o.label && o.fix).slice(0, 3);
  return { points: points.length > 1 ? points : null, options: options.length > 1 ? options : null };
}

const handlers = {
  async questions(issue) {
    const out = await ask(P.questions, P.questions.prompt(issue), config.repoPath);
    issue.deck = deck.validateDeck(out);
    issue.answers = [];
    issue.ask = [];
  },

  async spec(issue) {
    const out = await ask(P.spec, P.spec.prompt(issue, deck.decisions(issue)), config.repoPath);
    issue.spec = deck.buildSpec(issue, out);
    syncIssueLog(issue);
  },

  async implement(issue) {
    const base = await host().base();
    const branch = `swipeplan/issue-${issue.number}`;
    const wt = path.join(DATA, 'worktrees', `issue-${issue.number}`);
    await git(config.repoPath, 'worktree', 'remove', '--force', wt).catch(() => {});
    await git(config.repoPath, 'branch', '-D', branch).catch(() => {});
    await git(config.repoPath, 'worktree', 'add', '-b', branch, wt, base.ref, '--quiet');
    issue.work = { branch, wt, base: base.ref, baseBranch: base.branch };
    save();
    const out = await ask(P.implement, P.implement.prompt(issue, issue.spec, branch), wt);
    await commitAll(wt, `Implement #${issue.number}: ${issue.title}`);
    if (!Number((await git(wt, 'rev-list', '--count', `${base.ref}..HEAD`)).trim())) throw new Error('The agent finished without changing any code');
    await host().push(wt, branch);
    issue.build = out;
    issue.pr = await host().createPR({ branch, base: base.branch, title: deck.str(out.pr_title, 100) || issue.title, body: C.prBody(issue, out) });
  },

  async review(issue) {
    const { wt, base } = issue.work;
    const s = await ask(P.specReview, P.specReview.prompt(issue, issue.spec, base), wt);
    const c = await ask(P.codeReview, P.codeReview.prompt(issue, issue.spec, base), wt);
    const findings = [...(s.findings || []).slice(0, 4).map((f) => tidy(f, 'spec')), ...(c.findings || []).slice(0, 4).map((f) => tidy(f, 'code'))]
      .filter((f) => f.q).sort((a, b) => (a.risk === b.risk ? 0 : a.risk === 'high' ? -1 : 1))
      .map((f, i) => ({ id: 'f' + (i + 1), ...f }));
    issue.review = {
      match: issue.spec.decisions.map((d) => {
        const m = (s.match || []).find((x) => deck.slug(x.card) === d.card) || { state: 'unproven', note: 'The reviewer did not report on this decision' };
        return { card: d.card, text: d.spec, by: d.by, state: m.state, note: deck.str(m.note, 160) };
      }),
      scope: (s.scope || []).slice(0, 4).map((x) => ({ text: deck.str(x.text, 160), ok: !!x.ok })),
      evidence: (c.evidence || []).slice(0, 10).map((x) => ({ text: deck.str(x.text, 120), detail: deck.str(x.detail, 120), ok: !!x.ok })),
      chapters: (c.chapters || []).slice(0, 6).map((x) => ({ title: deck.str(x.title, 40), read: x.read, summary: deck.str(x.summary, 160), files: deck.list(x.files, 40, 200) })),
      minor: deck.list(c.minor, 6, 160),
      findings, sizes: await sizes(issue.work),
    };
    syncPrLog(issue);
  },

  // Other people's review comments on the PR become cards next to the agents' findings.
  async feedback(issue, extra) {
    const out = await ask(P.feedback, P.feedback.prompt(issue, extra.items), issue.work.wt);
    const list = issue.review.findings;
    for (const f of (out.findings || []).slice(0, 8)) {
      const src = extra.items[f.source];
      if (!src || !deck.str(f.q, 5)) continue;
      list.push({ id: 'f' + (list.length + 1), ...tidy({ ...f, where: f.where || src.where }, 'human'), author: src.author, original: deck.str(src.body, 4000) });
    }
    issue.seenFeedback = [...(issue.seenFeedback || []), ...extra.items.map((x) => x.id)];
    syncPrLog(issue);
  },

  async fix(issue, extra) {
    const f = issue.review.findings.find((x) => x.id === extra.id);
    const { wt, branch } = issue.work;
    const out = await ask(P.fix, P.fix.prompt(issue, f, branch), wt);
    await commitAll(wt, `Review fix: ${f.q}`);
    await host().push(wt, branch);
    f.result = deck.str(out.summary, 200) || 'Change made';
    f.fixed = out.done !== false;
    issue.review.sizes = await sizes(issue.work);
    log({ issue: issue.number, kind: 'review-fix', finding: f.q, fixed: f.fixed, result: f.result });
    syncPrLog(issue);
  },
};

// Comment writes run one after another per issue and never block the app.
const chains = new Map();
function chain(issue, fn) {
  const next = (chains.get(issue.number) || Promise.resolve()).then(fn).then(
    () => { if (issue.syncError) { issue.syncError = null; save(); } },
    (e) => { issue.syncError = e.message; save(); });
  chains.set(issue.number, next);
  return next;
}
function syncIssueLog(issue) {
  return chain(issue, async () => {
    issue.comments = issue.comments || {};
    issue.comments.decisions = await host().comment(issue.number, issue.comments.decisions, C.decisionLog(issue, deck.decisions(issue)));
    save();
  });
}
function postSpec(issue) {
  return chain(issue, async () => {
    issue.comments.spec = await host().comment(issue.number, issue.comments.spec, C.specComment(issue));
    save();
  });
}
function syncPrLog(issue) {
  return chain(issue, async () => {
    issue.comments = issue.comments || {};
    issue.comments.review = await host().comment(issue.pr.number, issue.comments.review, C.reviewLog(issue));
    save();
  });
}

async function merge(issue) {
  await host().mergePR(issue.pr, issue.work.branch, `${issue.build.pr_title || issue.title} (#${issue.number})`);
  issue.merged = true;
  issue.mergedAt = now();
  await git(config.repoPath, 'worktree', 'remove', '--force', issue.work.wt).catch(() => {});
  log({ issue: issue.number, kind: 'merge', pr: issue.pr.number });
  save();
  syncPrLog(issue);
}

const blank = (i) => ({ number: i.number, title: i.title, body: i.body, url: i.url || null, deck: null, answers: [], ask: [],
  spec: null, approved: false, job: null, pr: null, review: null, merged: false, comments: {} });

// Issues closed elsewhere drop off unless work on them already produced a PR.
// Only GitHub saying "closed" counts; a failed lookup leaves the issue as it is.
const MAX_LOOKUPS = 50; // per pass; the ones checked longest ago go first
async function dropClosed(listed) {
  const droppable = (i) => !i.closed && !i.pr && !busy(i);
  const missing = state.issues.filter((i) => !listed.has(i.number) && droppable(i))
    .sort((a, b) => (a.checkedAt || '').localeCompare(b.checkedAt || '')).slice(0, MAX_LOOKUPS);
  for (const mine of missing) {
    mine.checkedAt = now();
    try {
      const closed = await host().isClosed(mine.number);
      if (closed && droppable(mine)) mine.closed = true; // work may have started while we asked
      mine.checkError = null;
    } catch (e) {
      if (mine.checkError !== e.message) log({ issue: mine.number, kind: 'lookup', ok: false, error: e.message });
      mine.checkError = e.message;
    }
  }
}

// The scheduled pass: pull open issues, then generate questions in bulk.
let syncing = false;
async function tick() {
  if (!configured() || syncing) return;
  syncing = true;
  try {
    const open = await host().listIssues();
    for (const i of open) {
      const mine = findIssue(i.number);
      if (!mine) state.issues.push(blank(i));
      else Object.assign(mine, { closed: false }, mine.deck ? {} : { title: i.title, body: i.body, url: i.url || null });
    }
    await dropClosed(new Set(open.map((i) => i.number)));
    state.lastSync = now();
    state.syncError = null;
    state.issues.filter((i) => !i.deck && !i.job && !i.closed).slice(0, config.maxPerTick).forEach((i) => enqueue(i, 'questions'));
    // New reviews from other people on our open pull requests.
    for (const i of state.issues.filter((x) => x.pr && x.review && !x.merged && !x.job)) {
      const fresh = (await host().listFeedback(i.pr)).filter((x) => !(i.seenFeedback || []).includes(x.id));
      if (fresh.length) enqueue(i, 'feedback', { items: fresh });
    }
  } catch (e) {
    state.syncError = e.message;
  }
  syncing = false;
  save();
  settled();
}

function start() {
  // Anything that was mid-flight when the server stopped is surfaced for a retry.
  for (const i of state.issues) if (busy(i)) i.job = { ...i.job, status: 'failed', error: 'The server restarted while this was running' };
  save();
  schedule();
}

// (Re)start the timer; called at boot and whenever the interval or repo changes.
let nextTick = null;
let timerId = null;
function schedule() {
  clearInterval(timerId);
  const every = Math.max(1, config.intervalMinutes) * 60000;
  const run = () => { nextTick = new Date(Date.now() + every).toISOString(); tick(); };
  run();
  timerId = setInterval(run, every);
}

const queueInfo = () => ({ running, waiting: queue.length, nextSync: nextTick });

module.exports = { start, onSettled, schedule, tick, enqueue, advance, busy, merge, syncIssueLog, syncPrLog, postSpec, blank, queueInfo };
