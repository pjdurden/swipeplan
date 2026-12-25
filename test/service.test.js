// Service files are generated into temp folders. launchctl and systemctl are never run.
const { test, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const service = require('../lib/service');
const { tempDir } = require('../test-support/fakes');

const root = tempDir();
after(() => fs.rmSync(root, { recursive: true, force: true }));
const has = (cmd) => !spawnSync(cmd, ['--version']).error;
const NASTY = '/opt/a & b <c>/100%/"q"/$HOME/back\\slash';
let n = 0;
const place = () => { const home = path.join(root, 'home' + n++); fs.mkdirSync(home); return home; };
const fake = (over = {}) => { const ran = [], said = []; return { ran, said, run: (...a) => { ran.push(a.join(' ')); }, busy: async () => false, say: (s) => said.push(s), ...over }; };

test('launchd plist carries PATH, port and data folder, and is valid', () => {
  const p = service.plan({ platform: 'darwin', home: '/Users/x', env: { PATH: NASTY + ':/usr/bin', PORT: '9000', SWIPEPLAN_DATA: '/d', GH_TOKEN: 'hunter2' } });
  assert.strictEqual(p.file, '/Users/x/Library/LaunchAgents/com.swipeplan.server.plist');
  assert.ok(!p.content.includes('hunter2'));
  assert.match(p.content, /<key>PORT<\/key><string>9000<\/string>/);
  if (!has('plutil') && process.platform !== 'darwin') return;
  const r = spawnSync('plutil', ['-convert', 'json', '-o', '-', '-'], { input: p.content, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const d = JSON.parse(r.stdout);
  assert.deepStrictEqual(d.EnvironmentVariables, { PATH: NASTY + ':/usr/bin', PORT: '9000', SWIPEPLAN_DATA: '/d' });
  assert.strictEqual(d.ProgramArguments[1], path.join(__dirname, '..', 'server.js'));
  assert.ok(d.RunAtLoad && d.KeepAlive);
  assert.strictEqual(d.StandardOutPath, '/d/server.log');
});

test('systemd unit escapes what systemd would expand', (t) => {
  const p = service.plan({ platform: 'linux', home: '/home/x', env: { PATH: NASTY } });
  assert.strictEqual(p.file, '/home/x/.config/systemd/user/swipeplan.service');
  assert.ok(p.content.includes('Environment="PATH=/opt/a & b <c>/100%%/\\"q\\"/$HOME/back\\\\slash"'), p.content);
  assert.match(p.content, /WantedBy=default\.target/);
  assert.match(p.content, /StandardOutput=append:\/home\/x\/\.swipeplan\/server\.log/);
  assert.strictEqual(service.plan({ platform: 'linux', home: '/home/x', env: { XDG_CONFIG_HOME: '/cfg' } }).file, '/cfg/systemd/user/swipeplan.service');
  if (!has('systemd-analyze')) return t.diagnostic('systemd-analyze is not here; the unit was not checked by systemd');
  const file = path.join(root, 'swipeplan.service');
  fs.writeFileSync(file, service.plan({ platform: 'linux', home: root, env: { PATH: process.env.PATH } }).content);
  const r = spawnSync('systemd-analyze', ['--user', 'verify', file], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
});

test('a line break cannot add lines to the file, and other systems are refused', () => {
  assert.throws(() => service.plan({ platform: 'linux', home: '/h', env: { PATH: '/bin\nExecStart=/bin/evil' } }), /line break/);
  assert.throws(() => service.plan({ platform: 'win32', home: '/h', env: {} }), /macOS/);
});

test('the node on the PATH is preferred over its versioned real path', () => {
  const bin = path.join(place(), 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  assert.ok(service.plan({ platform: 'darwin', home: '/h', env: { PATH: '/nowhere:' + bin } }).content.includes(`<string>${bin}/node</string>`));
});

test('install then uninstall on macOS', async () => {
  const home = place(), io = fake();
  const o = { platform: 'darwin', home, env: { PATH: '/bin', GH_TOKEN: 'x' } };
  await service.install(o, io);
  const { file } = service.plan(o);
  const gui = 'gui/' + process.getuid();
  assert.deepStrictEqual(io.ran, [`launchctl bootstrap ${gui} ${file}`]);
  assert.strictEqual(fs.statSync(path.join(home, '.swipeplan', 'server.log')).mode & 0o777, 0o600);
  assert.ok(io.said.some((s) => /GH_TOKEN/.test(s)));
  service.uninstall(o, io);
  assert.strictEqual(io.ran[1], `launchctl bootout ${gui}/com.swipeplan.server`);
  assert.ok(!fs.existsSync(file) && fs.existsSync(path.join(home, '.swipeplan')));
  service.uninstall(o, io);
  assert.match(io.said.at(-1), /Not installed/);
  assert.strictEqual(io.ran.length, 2);
});

test('installing again on Linux replaces the running copy', async () => {
  const home = place(), io = fake();
  const o = { platform: 'linux', home, env: {} };
  await service.install(o, io);
  await service.install(o, io);
  assert.deepStrictEqual(io.ran, ['systemctl --user daemon-reload', 'systemctl --user enable --now swipeplan.service',
    'systemctl --user disable --now swipeplan.service', 'systemctl --user daemon-reload', 'systemctl --user enable --now swipeplan.service']);
});

test('install refuses while something else holds the port', async () => {
  const home = place(), io = fake({ busy: async () => true });
  const o = { platform: 'darwin', home, env: { PORT: '9001' } };
  await assert.rejects(service.install(o, io), /port 9001/);
  assert.ok(!fs.existsSync(service.plan(o).file));
  assert.deepStrictEqual(io.ran, []);
});

test('the command line with --dir only writes and removes the file', () => {
  const home = place(), dir = path.join(home, 'out');
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
  let r = run('install-service', '--dir', dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /Not loaded/);
  assert.strictEqual(fs.readdirSync(dir).length, 1);
  assert.ok(!fs.existsSync(path.join(home, '.swipeplan')) && !fs.existsSync(path.join(home, 'Library')));
  r = run('uninstall-service', '--dir', dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readdirSync(dir).length, 0);
  assert.strictEqual(run('install-service', '--dri', dir).status, 1);
});
