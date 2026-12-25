// Tells the owner when the agent has put something new in front of them.
// Two channels: Web Push to subscribed browsers, and an optional plain POST to
// an ntfy-style URL, which also works where the app is not on HTTPS.
const { config, state, save, log } = require('./store');
const push = require('./push');

// Questions for several issues are written back to back. Wait for the batch, but not longer than this.
const HOLD_MS = 5 * 60000;

let waiting = null;   // () => { cards, findings, specs, merges }, each a list of issues
let heldSince = null;
let holdTimer = null;

const KINDS = {
  cards: ['issue with questions', 'issues with questions'],
  findings: ['review finding', 'review findings'],
  specs: ['spec to approve', 'specs to approve'],
  merges: ['pull request to merge', 'pull requests to merge'],
};

// One entry per thing waiting, with a name that stays the same until it is dealt with.
function items() {
  return Object.entries(waiting()).flatMap(([kind, issues]) => issues.flatMap((issue) => (kind === 'findings'
    ? issue.review.findings.filter((f) => !f.answer).map((f) => ({ key: `${issue.number}:findings:${f.id}`, kind, issue }))
    : [{ key: `${issue.number}:${kind}`, kind, issue }])));
}

function describe(fresh) {
  const counts = Object.entries(KINDS).map(([kind, [one, many]]) => {
    const n = fresh.filter((x) => x.kind === kind).length;
    return n ? `${n} ${n === 1 ? one : many}` : null;
  }).filter(Boolean).join(', ');
  const issues = [...new Set(fresh.map((x) => x.issue))];
  return { counts, detail: issues.length === 1 ? `#${issues[0].number} ${issues[0].title}` : null };
}

function parseUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  let url;
  try { url = new URL(text); } catch { throw new Error('The notification URL is not a valid address'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('The notification URL must start with http:// or https://');
  return text;
}

// The text goes to someone else's server unencrypted, so it carries counts only: no titles, no repo, no link.
async function post(title, body) {
  const url = new URL(config.ntfyUrl);
  const headers = { title, 'content-type': 'text/plain; charset=utf-8' };
  if (url.username) {
    headers.authorization = 'Basic ' + Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64');
    url.username = url.password = '';
  }
  let r;
  try { r = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15000) }); }
  catch { throw new Error(`Could not reach ${url.host}`); }
  if (!r.ok) throw new Error(`${url.host} answered ${r.status}`);
}

async function deliver(title, counts, detail) {
  const [web, plain] = await Promise.all([
    push.send({ title, body: detail ? `${counts}\n${detail}` : counts, url: '/#/batch' }),
    config.ntfyUrl ? post(title, counts).then(() => ({ sent: 1, errors: [] }), (e) => ({ sent: 0, errors: [e.message] })) : { sent: 0, errors: [] },
  ]);
  const result = { sent: web.sent + plain.sent, errors: [...web.errors, ...plain.errors] };
  if (result.sent || result.errors.length) log({ kind: 'notify', text: counts, ...result });
  state.notifyError = result.errors[0] || null;
  save();
  return result;
}

// Called whenever the agent finishes something. Sends one message for everything new.
function check() {
  clearTimeout(holdTimer);
  const now = items();
  const open = new Set(now.map((x) => x.key));
  const sorting = (key) => state.issues.some((i) => i.job && i.job.type === 'feedback' && key.startsWith(i.number + ':'));
  // A pull request is briefly not ready to merge while new comments on it are read; do not announce it twice.
  state.notified = state.notified.filter((key) => open.has(key) || sorting(key));
  const fresh = now.filter((x) => !state.notified.includes(x.key));
  if (!fresh.length) { heldSince = null; return save(); }
  const more = state.issues.some((i) => i.job && i.job.status !== 'failed' && ['questions', 'feedback'].includes(i.job.type));
  heldSince = heldSince || Date.now();
  const left = heldSince + HOLD_MS - Date.now();
  if (more && left > 0) { holdTimer = setTimeout(check, left); holdTimer.unref(); return save(); }
  heldSince = null;
  state.notified.push(...fresh.map((x) => x.key));
  save();
  const { counts, detail } = describe(fresh);
  deliver('SwipePlan: your turn', counts, detail).catch((e) => log({ kind: 'notify', error: e.message }));
}

// The owner just acted on this issue in the app, so what it shows now is not news.
function seen(number) {
  const mine = items().map((x) => x.key).filter((key) => key.startsWith(number + ':'));
  state.notified = [...state.notified.filter((key) => !key.startsWith(number + ':')), ...mine];
}

function start(source) {
  waiting = source;
  // First run with notifications: what is already waiting is old news.
  if (!state.notified) state.notified = items().map((x) => x.key);
}

const test = () => {
  if (!config.ntfyUrl && !push.devices().length) throw new Error('No device or notification URL is set up yet');
  return deliver('SwipePlan', 'Test: notifications work', null);
};

module.exports = { start, check, seen, test, parseUrl };
