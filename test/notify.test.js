// When a message is sent, and when it is not. Then the whole path through the real server.
const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { ISSUES, issue, setup, startServer, until, tempDir } = require('../test-support/fakes');

const data = tempDir();
process.env.SWIPEPLAN_DATA = data;
const { config, state } = require('../lib/store');
const notify = require('../lib/notify');

// An ntfy-like server that remembers what it was sent.
const inbox = [];
let answer = 200;
const sink = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => { inbox.push({ url: req.url, title: req.headers.title, auth: req.headers.authorization, body }); res.writeHead(answer).end(); });
});
const ready = new Promise((r) => sink.listen(0, '127.0.0.1', r));
const sinkUrl = () => `http://127.0.0.1:${sink.address().port}/topic`;
after(() => { sink.close(); fs.rmSync(data, { recursive: true, force: true }); });

const work = { cards: [], findings: [], specs: [], merges: [] };
const settle = () => new Promise((r) => setTimeout(r, 60));
beforeEach(async () => {
  await ready;
  inbox.length = 0;
  answer = 200;
  for (const k in work) work[k] = [];
  state.issues = [];
  state.notified = undefined;
  config.ntfyUrl = sinkUrl();
  notify.start(() => work);
});

test('new things are announced once, together, and without titles', async () => {
  work.cards = [{ number: 1, title: 'Secret plan' }, { number: 2, title: 'Two' }];
  work.findings = [{ number: 3, review: { findings: [{ id: 'f1' }, { id: 'f2', answer: 'yes' }] } }];
  notify.check();
  await until(() => inbox.length, 'the message');
  assert.deepStrictEqual(inbox[0], { url: '/topic', title: 'SwipePlan: your turn', auth: undefined, body: '2 issues with questions, 1 review finding' });
  notify.check();
  await settle();
  assert.strictEqual(inbox.length, 1);
  work.findings[0].review.findings.push({ id: 'f3' });
  notify.check();
  await until(() => inbox.length === 2, 'the second message');
  assert.strictEqual(inbox[1].body, '1 review finding');
});

test('what was already waiting on the first run is not news', async () => {
  work.specs = [{ number: 1, title: 'Old' }];
  state.notified = undefined;
  notify.start(() => work);
  notify.check();
  await settle();
  assert.strictEqual(inbox.length, 0);
});

test('what the owner causes in the app is not news, but other issues still are', async () => {
  work.merges = [{ number: 1, title: 'Mine' }];
  work.cards = [{ number: 11, title: 'Theirs' }];
  notify.seen(1);
  notify.check();
  await until(() => inbox.length, 'the message');
  assert.strictEqual(inbox[0].body, '1 issue with questions');
});

test('something that comes back after being dealt with is announced again', async () => {
  work.specs = [{ number: 1, title: 'A' }];
  notify.check();
  await until(() => inbox.length === 1, 'the first message');
  work.specs = [];
  notify.check();
  work.specs = [{ number: 1, title: 'A' }];
  notify.check();
  await until(() => inbox.length === 2, 'the second message');
});

test('a batch of question decks is held until the last one is written', async () => {
  state.issues = [{ number: 2, job: { type: 'questions', status: 'queued' } }];
  work.cards = [{ number: 1, title: 'A' }];
  notify.check();
  await settle();
  assert.strictEqual(inbox.length, 0);
  state.issues[0].job = null;
  work.cards.push({ number: 2, title: 'B' });
  notify.check();
  await until(() => inbox.length, 'the message');
  assert.strictEqual(inbox[0].body, '2 issues with questions');
});

test('reading new comments does not announce the same merge twice', async () => {
  state.issues = [{ number: 1, job: null }];
  work.merges = [{ number: 1, title: 'A' }];
  notify.check();
  await until(() => inbox.length === 1, 'the message');
  state.issues[0].job = { type: 'feedback', status: 'running' };
  work.merges = [];
  notify.check();
  state.issues[0].job = null;
  work.merges = [{ number: 1, title: 'A' }];
  notify.check();
  await settle();
  assert.strictEqual(inbox.length, 1);
});

test('a login in the URL is sent as a header, and failures never repeat the URL', async () => {
  config.ntfyUrl = sinkUrl().replace('//', '//me:p%40ss@');
  assert.deepStrictEqual(await notify.test(), { sent: 1, errors: [] });
  assert.strictEqual(inbox[0].auth, 'Basic ' + Buffer.from('me:p@ss').toString('base64'));
  answer = 403;
  const r = await notify.test();
  assert.deepStrictEqual(r, { sent: 0, errors: [`127.0.0.1:${sink.address().port} answered 403`] });
  assert.strictEqual(state.notifyError, r.errors[0]);
});

test('parseUrl accepts web addresses only', () => {
  assert.strictEqual(notify.parseUrl('  '), null);
  assert.strictEqual(notify.parseUrl(' https://ntfy.sh/a '), 'https://ntfy.sh/a');
  assert.throws(() => notify.parseUrl('ntfy.sh/a'), /not a valid address/);
  assert.throws(() => notify.parseUrl('file:///etc/passwd'), /http/);
});

test('through the real server: an issue on GitHub becomes one message', async () => {
  const world = setup({ [ISSUES]: [issue(1, 'Dark mode'), issue(2, 'Export')] });
  world.writeConfig({ ntfyUrl: sinkUrl() });
  let server = await startServer(world);
  try {
    await until(() => inbox.length, 'the message');
    assert.strictEqual(inbox[0].body, '2 issues with questions');

    // Settings and push routes.
    assert.strictEqual((await fetch(server.base + '/api/push')).status, 401);
    assert.strictEqual((await fetch(server.base + '/manifest.json')).status, 401);
    assert.strictEqual((await fetch(server.base + '/icon.png')).status, 200);
    const info = (await server.call('/api/push?endpoint=x')).body;
    assert.strictEqual(info.known, false);
    assert.strictEqual(Buffer.from(info.key, 'base64url').length, 65);
    assert.strictEqual((await server.call('/api/push/subscribe', { endpoint: 'http://x' })).status, 400);
    assert.strictEqual((await server.call('/api/push/constructor', {})).status, 404);
    assert.strictEqual((await server.call('/api/setup', { ntfyUrl: 'ftp://x' })).status, 400);
    assert.strictEqual((await server.call('/api/setup')).body.ntfyUrl, sinkUrl());

    // A restart does not repeat old news.
    await server.stop();
    server = await startServer(world);
    await until(async () => (await server.call('/api/issues')).body.lastSync, 'the first pass');
    await settle();
    assert.strictEqual(inbox.length, 1);
    assert.strictEqual((await server.call('/api/setup', { ntfyUrl: '' })).body.ntfyUrl, '');
    assert.strictEqual(fs.statSync(path.join(world.data, 'config.json')).mode & 0o777, 0o600);
  } finally { await server.stop(); world.cleanup(); }
});
