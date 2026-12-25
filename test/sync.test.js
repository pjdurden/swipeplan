// The scheduled pass: which tracked issues stay, which drop off, and why.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ISSUES, REPO, issue, setup } = require('../test-support/fakes');

const world = setup();
Object.assign(process.env, world.env);
const { config, state } = require('../lib/store');
const pipeline = require('../lib/pipeline');
config.maxPerTick = 0; // no agent runs here

const DECK = { cards: [{ id: 'a', type: 'yesno', q: 'Do it?', weight: 3, options: [{ v: 'yes', label: 'Yes' }, { v: 'no', label: 'No' }] }] };
const tracked = (number, extra = {}) => ({ ...pipeline.blank({ number, title: 'Issue ' + number, body: '' }), ...extra });
const get = (n) => `GET repos/${REPO}/issues/${n}`;
const closed = () => state.issues.filter((i) => i.closed).map((i) => i.number);
const page2 = ISSUES.replace(/&page=1$/, '&page=2');

beforeEach(() => { fs.rmSync(path.join(world.root, 'gh', 'calls.jsonl'), { force: true }); state.issues = []; state.syncError = null; });
after(world.cleanup);

test('with more than 50 open issues and pull requests, nothing tracked vanishes', async () => {
  // 130 rows: 70 pull requests first, then 60 issues, the last 30 of them on page 2.
  const rows = Array.from({ length: 130 }, (_, i) => issue(i + 1, 'Issue ' + (i + 1), i < 70 ? { pull_request: {} } : {}));
  world.setRoutes({ [ISSUES]: rows.slice(0, 100), [page2]: rows.slice(100) });
  state.issues = [tracked(75, { deck: DECK }), tracked(130, { deck: DECK })];
  await pipeline.tick();
  assert.strictEqual(state.syncError, null);
  assert.strictEqual(state.issues.length, 60);
  assert.deepStrictEqual(closed(), []);
  assert.strictEqual(world.calls().length, 2); // everything was listed, so nothing had to be looked up
});

test('an open issue missing from the list stays, a closed one drops off', async () => {
  world.setRoutes({ [ISSUES]: [issue(1, 'Listed')], [get(2)]: issue(2, 'Open', { state: 'open' }), [get(3)]: issue(3, 'Closed', { state: 'closed' }) });
  state.issues = [tracked(1), tracked(2, { deck: DECK }), tracked(3, { deck: DECK })];
  await pipeline.tick();
  assert.deepStrictEqual(closed(), [3]);
  world.setRoutes({ [ISSUES]: [issue(1, 'Listed')], [get(2)]: issue(2, 'Open', { state: 'open' }) });
  await pipeline.tick();
  assert.strictEqual(world.calls().filter((c) => c.call === get(3)).length, 1); // not asked about again
});

test('a failed lookup leaves the issue unchanged and does not stop the others', async () => {
  world.setRoutes({ [ISSUES]: [], [get(1)]: { $fail: 'Server Error (HTTP 502)' }, [get(3)]: issue(3, 'Closed', { state: 'closed' }) });
  state.issues = [tracked(1, { deck: DECK }), tracked(2), tracked(3)]; // 2 answers 404
  await pipeline.tick();
  assert.deepStrictEqual(closed(), [3]);
  assert.match(state.issues[0].checkError, /502/);
  assert.match(state.issues[1].checkError, /404/);
  assert.strictEqual(state.issues[0].deck, DECK);
  assert.strictEqual(state.syncError, null);
});

test('a failed list changes nothing', async () => {
  world.setRoutes({ [ISSUES]: Array.from({ length: 100 }, (_, i) => issue(i + 10, 'x')), [page2]: { $fail: 'Server Error (HTTP 502)' }, [get(1)]: issue(1, 'x', { state: 'closed' }) });
  state.issues = [tracked(1)];
  await pipeline.tick();
  assert.match(state.syncError, /502/);
  assert.deepStrictEqual([state.issues.length, closed()], [1, []]);
});

test('an issue that is open again comes back with its answers', async () => {
  world.setRoutes({ [ISSUES]: [issue(1, 'Back')] });
  state.issues = [tracked(1, { deck: DECK, closed: true, answers: [{ card: 'a', v: 'yes', by: 'you' }] })];
  await pipeline.tick();
  assert.deepStrictEqual(closed(), []);
  assert.strictEqual(state.issues[0].answers.length, 1);
});

test('issues with a pull request are kept without asking', async () => {
  world.setRoutes({ [ISSUES]: [] });
  state.issues = [tracked(1, { deck: DECK, pr: { number: 5 } })];
  await pipeline.tick();
  assert.deepStrictEqual(closed(), []);
  assert.strictEqual(world.calls().length, 1);
});
