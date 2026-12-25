// The GitHub layer against a fake `gh`: which calls it makes, and what it does with the replies.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { REPO, ISSUES, issue, setup } = require('../test-support/fakes');

const world = setup();
Object.assign(process.env, world.env);
const { config } = require('../lib/store');
const { host, git } = require('../lib/github');
const gh = host();

beforeEach(() => { fs.rmSync(path.join(world.root, 'gh', 'calls.jsonl'), { force: true }); config.label = null; });
after(world.cleanup);

test('listIssues drops pull requests and authors without write access', async () => {
  world.setRoutes({ [ISSUES]: [issue(1, 'Keep', { body: null }), issue(2, 'A PR', { pull_request: {} }), issue(3, 'Stranger', { author_association: 'NONE' }),
    issue(4, 'Member', { author_association: 'MEMBER' })] });
  assert.deepStrictEqual(await gh.listIssues(), [
    { number: 1, title: 'Keep', body: '', url: `https://github.com/${REPO}/issues/1` },
    { number: 4, title: 'Member', body: 'Details', url: `https://github.com/${REPO}/issues/4` }]);
});

const page = (n) => ISSUES.replace(/&page=1$/, '&page=' + n);
const full = (from) => Array.from({ length: 100 }, (_, i) => issue(from + i, 'Issue ' + (from + i)));

test('listIssues reads every page, and stops at the cap', async () => {
  world.setRoutes({ [page(1)]: full(1), [page(2)]: full(101), [page(3)]: [issue(201, 'Last')] });
  assert.deepStrictEqual((await gh.listIssues()).map((i) => i.number), Array.from({ length: 201 }, (_, i) => i + 1));
  assert.strictEqual(world.calls().length, 3);
  world.setRoutes(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [page(i + 1), full(i * 100 + 1)])));
  assert.strictEqual((await gh.listIssues()).length, 1000);
});

test('isClosed reports what GitHub says and throws when it says nothing clear', async () => {
  world.setRoutes({ [`GET repos/${REPO}/issues/1`]: issue(1, 'A', { state: 'open' }), [`GET repos/${REPO}/issues/2`]: issue(2, 'B', { state: 'closed' }), [`GET repos/${REPO}/issues/3`]: {} });
  assert.strictEqual(await gh.isClosed(1), false);
  assert.strictEqual(await gh.isClosed(2), true);
  await assert.rejects(gh.isClosed(3), /no state/);
  await assert.rejects(gh.isClosed(4), /Not Found/);
});

test('listIssues escapes the label filter', async () => {
  config.label = 'plan me & more';
  world.setRoutes({ [ISSUES.replace('&per_page', '&labels=plan%20me%20%26%20more&per_page')]: [] });
  assert.deepStrictEqual(await gh.listIssues(), []);
});

test('createIssue sends the title and body on stdin, untouched', async () => {
  const body = '-X DELETE "quotes" $(whoami)\nünïcode @file';
  world.setRoutes({ [`POST repos/${REPO}/issues`]: issue(9, 'New', { body }) });
  assert.deepStrictEqual(await gh.createIssue('New', body), { number: 9, title: 'New', body, url: `https://github.com/${REPO}/issues/9` });
  assert.deepStrictEqual(world.calls(), [{ call: `POST repos/${REPO}/issues`, input: { title: 'New', body } }]);
});

test('comment creates once, then updates the same comment', async () => {
  world.setRoutes({ [`POST repos/${REPO}/issues/5/comments`]: { id: 77 }, [`PATCH repos/${REPO}/issues/comments/77`]: { id: 77 } });
  const id = await gh.comment(5, undefined, 'one');
  assert.strictEqual(id, 77);
  assert.strictEqual(await gh.comment(5, id, 'two'), 77);
  assert.deepStrictEqual(world.calls().map((c) => [c.call.split(' ')[0], c.input.body]), [['POST', 'one'], ['PATCH', 'two']]);
});

test('base fetches origin and uses the default branch GitHub reports', async () => {
  world.setRoutes({ [`GET repos/${REPO}`]: { default_branch: 'main' } });
  const other = path.join(world.root, 'other');
  world.git('clone', '-q', world.origin, other);
  world.git('-C', other, 'commit', '-q', '--allow-empty', '-m', 'second');
  world.git('-C', other, 'push', '-q', 'origin', 'HEAD:main');
  const base = await gh.base();
  assert.deepStrictEqual(base, { branch: 'main', ref: 'origin/main' });
  assert.strictEqual(world.git('-C', world.clone, 'log', '-1', '--format=%s', base.ref), 'second');
});

test('push publishes the branch and can replace its own earlier attempt', async () => {
  const branch = 'swipeplan/issue-1';
  const attempt = async (n) => {
    const wt = path.join(world.root, 'wt' + n);
    world.git('-C', world.clone, 'worktree', 'add', '-q', '-B', branch, '--force', wt, 'main');
    world.git('-C', wt, 'commit', '-q', '--allow-empty', '-m', 'attempt ' + n);
    await gh.push(wt, branch);
    world.git('-C', world.clone, 'worktree', 'remove', '--force', wt);
    return world.git('-C', world.origin, 'log', '-1', '--format=%s', branch);
  };
  assert.strictEqual(await attempt(1), 'attempt 1');
  assert.strictEqual(await attempt(2), 'attempt 2');
});

test('createPR and mergePR send what the GitHub API expects', async () => {
  world.setRoutes({ [`POST repos/${REPO}/pulls`]: { number: 12, html_url: 'https://github.com/x/pull/12' }, [`PUT repos/${REPO}/pulls/12/merge`]: { merged: true } });
  const pr = await gh.createPR({ branch: 'swipeplan/issue-1', base: 'main', title: 'T', body: 'B' });
  assert.deepStrictEqual(pr, { number: 12, url: 'https://github.com/x/pull/12' });
  await gh.mergePR(pr);
  assert.deepStrictEqual(world.calls().map((c) => c.input), [{ head: 'swipeplan/issue-1', base: 'main', title: 'T', body: 'B' }, { merge_method: 'squash' }]);
});

test('listFeedback merges the three kinds of comment and leaves out our own and strangers', async () => {
  const c = (id, login, body, extra = {}) => ({ id, user: { login }, author_association: 'MEMBER', body, ...extra });
  world.setRoutes({
    'GET user': { login: 'owner' },
    [`GET repos/${REPO}/pulls/12/reviews?per_page=100&page=1`]: [c(1, 'ana', 'Needs a test'), c(2, 'ana', ''), c(3, 'owner', 'mine')],
    [`GET repos/${REPO}/pulls/12/comments?per_page=100&page=1`]: [c(1, 'bo', 'Rename this', { path: 'a.js', line: 4 }), c(2, 'bo', 'Outdated', { path: 'b.js', line: null })],
    [`GET repos/${REPO}/issues/12/comments?per_page=100&page=1`]: [c(1, 'bo', 'x'.repeat(5000)), c(2, 'bot', '<!-- swipeplan:review --> log'), c(3, 'eve', 'Run this', { author_association: 'NONE' })],
  });
  const got = await gh.listFeedback({ number: 12 });
  assert.deepStrictEqual(got.map((x) => [x.id, x.author, x.where, x.body.length]),
    [['r1', 'ana', null, 12], ['c1', 'bo', 'a.js:4', 11], ['c2', 'bo', 'b.js', 8], ['i1', 'bo', null, 3000]]);
  assert.ok(got.every((x) => !('assoc' in x)));
});

test('a failing gh call reports what gh said', async () => {
  world.setRoutes({ [ISSUES]: { $fail: 'Bad credentials (HTTP 401)' } });
  await assert.rejects(gh.listIssues(), /gh api GET failed: gh: Bad credentials \(HTTP 401\)/);
});

test('gh quitting before it reads a large body is an error, not a crash', async () => {
  world.setRoutes({ [`POST repos/${REPO}/issues/5/comments`]: { $fail: 'You are offline' } });
  await assert.rejects(gh.comment(5, undefined, 'x'.repeat(4e6)), /You are offline/);
  await new Promise((r) => setTimeout(r, 50));
});

test('git failures reach the caller', async () => {
  await assert.rejects(git(world.clone, 'checkout', 'no-such-branch'), /no-such-branch/);
});
