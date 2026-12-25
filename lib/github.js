// Everything that touches the repo host. Two backends with the same shape:
// "github" talks to the real repo through the gh CLI the user is logged into;
// "local" needs no network and keeps issues, comments and PRs on disk.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { DATA, config } = require('./store');

function exec(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.filter((a) => !a.startsWith('-')).slice(0, 2).join(' ')} failed: ${(stderr || err.message).trim().slice(0, 300)}`));
      else resolve(stdout);
    });
    // A command that fails early stops reading; the callback above reports why.
    child.stdin.on('error', () => {});
    if (input != null) child.stdin.end(input);
  });
}
const git = (dir, ...args) => exec('git', ['-C', dir, ...args]);

async function api(method, route, body) {
  const out = await exec('gh', ['api', '-X', method, route, ...(body ? ['--input', '-'] : [])], body ? JSON.stringify(body) : undefined);
  return out.trim() ? JSON.parse(out) : null;
}

// Read a list to its end, or to a cap that keeps a huge repo from stalling the pass.
const PAGE = 100, MAX_PAGES = 10;
async function pages(route) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = await api('GET', `${route}${route.includes('?') ? '&' : '?'}per_page=${PAGE}&page=${page}`);
    all.push(...rows);
    if (rows.length < PAGE) break;
  }
  return all;
}

const github = {
  async listIssues() {
    const label = config.label ? `&labels=${encodeURIComponent(config.label)}` : '';
    const rows = await pages(`repos/${config.repo}/issues?state=open${label}`);
    return rows
      .filter((r) => !r.pull_request && config.associations.includes(r.author_association))
      .map((r) => ({ number: r.number, title: r.title, body: r.body || '', url: r.html_url }));
  },
  // Ask about one issue. Being missing from listIssues proves nothing: it may be
  // past the cap, or have lost its label. Throws when GitHub gives no clear answer.
  async isClosed(number) {
    const { state } = await api('GET', `repos/${config.repo}/issues/${number}`) || {};
    if (state !== 'open' && state !== 'closed') throw new Error(`GitHub gave no state for #${number}`);
    return state === 'closed';
  },
  async createIssue(title, body) {
    const r = await api('POST', `repos/${config.repo}/issues`, { title, body });
    return { number: r.number, title: r.title, body: r.body || '', url: r.html_url };
  },
  // Create a comment, or update it in place when we already own one.
  async comment(number, id, body) {
    if (id) return (await api('PATCH', `repos/${config.repo}/issues/comments/${id}`, { body })).id;
    return (await api('POST', `repos/${config.repo}/issues/${number}/comments`, { body })).id;
  },
  async base() {
    await git(config.repoPath, 'fetch', 'origin', '--quiet');
    const branch = (await api('GET', `repos/${config.repo}`)).default_branch;
    return { branch, ref: 'origin/' + branch };
  },
  // The branch name is ours alone (swipeplan/issue-N), so replacing it on a retry is safe.
  push: (worktree, branch) => git(worktree, 'push', '--force', '-u', 'origin', branch, '--quiet'),
  async createPR({ branch, base, title, body }) {
    const r = await api('POST', `repos/${config.repo}/pulls`, { head: branch, base, title, body });
    return { number: r.number, url: r.html_url };
  },
  mergePR: (pr) => api('PUT', `repos/${config.repo}/pulls/${pr.number}/merge`, { merge_method: 'squash' }),
  // What other people wrote on the pull request: review summaries, inline
  // comments and conversation comments. Our own comments and the owner's are left out,
  // and so is anyone without write access, because this text reaches an agent.
  async listFeedback(pr) {
    me = me || (await api('GET', 'user')).login;
    const base = `repos/${config.repo}`;
    const [reviews, inline, convo] = await Promise.all([
      pages(`${base}/pulls/${pr.number}/reviews`),
      pages(`${base}/pulls/${pr.number}/comments`),
      pages(`${base}/issues/${pr.number}/comments`),
    ]);
    const item = (prefix, c, where) => ({ id: prefix + c.id, author: c.user.login, assoc: c.author_association, body: c.body || '', where });
    return [
      ...reviews.map((r) => item('r', r, null)),
      ...inline.map((c) => item('c', c, c.path + (c.line ? ':' + c.line : ''))),
      ...convo.filter((c) => !/<!-- swipeplan:/.test(c.body || '')).map((c) => item('i', c, null)),
    ].filter((x) => x.body.trim() && x.author !== me && config.associations.includes(x.assoc))
      .map(({ assoc, ...x }) => ({ ...x, body: x.body.slice(0, 3000) }));
  },
};
let me = null;

const LOCAL = path.join(DATA, 'local');
const readLocal = (name, fallback) => {
  const file = path.join(LOCAL, name);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
};
const writeLocal = (name, value) => {
  fs.mkdirSync(LOCAL, { recursive: true });
  fs.writeFileSync(path.join(LOCAL, name), JSON.stringify(value, null, 2));
};

const local = {
  async listIssues() { return readLocal('issues.json', []); },
  // The file holds every local issue, so one that was taken out of it is closed.
  async isClosed(number) { return !readLocal('issues.json', []).some((i) => i.number === number); },
  async createIssue(title, body) {
    const issues = readLocal('issues.json', []);
    const issue = { number: Math.max(0, ...issues.map((i) => i.number)) + 1, title, body, url: null };
    writeLocal('issues.json', [...issues, issue]);
    return issue;
  },
  async comment(number, id, body) {
    const comments = readLocal('comments.json', {});
    const key = id || 'c' + (Object.keys(comments).length + 1);
    comments[key] = { on: number, body };
    writeLocal('comments.json', comments);
    return key;
  },
  async base() {
    const branch = (await git(config.repoPath, 'rev-parse', '--abbrev-ref', 'HEAD')).trim();
    return { branch, ref: branch };
  },
  async push() {},
  async createPR({ branch, title, body }) {
    const prs = readLocal('prs.json', []);
    const pr = { number: 1000 + prs.length + 1, url: null, branch, title, body };
    writeLocal('prs.json', [...prs, pr]);
    return { number: pr.number, url: null, branch };
  },
  async listFeedback(pr) { return readLocal('feedback.json', []).filter((f) => f.pr === pr.number).map(({ pr: _, ...f }) => f); },
  async mergePR(pr, branch, title) {
    await git(config.repoPath, 'merge', '--squash', branch);
    await git(config.repoPath, 'commit', '-m', title, '--quiet');
  },
};

const host = () => (config.mode === 'local' ? local : github);

module.exports = { host, git, exec };
