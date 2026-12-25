// Stand-ins for `gh` and `claude`, a throwaway GitHub-like repo, and a way to
// start the real server against them. Nothing here touches the network, the
// real ~/.swipeplan or a logged-in account.
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const REPO = 'acme/widgets';
const tempDir = (name = 'swipeplan-test-') => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));

function script(dir, name, fn) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n(${fn})();\n`, { mode: 0o755 });
}

// Fake gh. Answers `gh api` from FAKE_GH_DIR/routes.json, {"GET path": body}, and appends each
// call to calls.jsonl. A body of {"$fail": "message"} fails like gh does. Unknown routes fail with a 404.
function fakeGh() {
  const fs = require('fs');
  const dir = process.env.FAKE_GH_DIR;
  const args = process.argv.slice(2);
  const routes = JSON.parse(fs.readFileSync(dir + '/routes.json', 'utf8'));
  if (args[0] !== 'api' || args[1] !== '-X') { console.error('unexpected gh arguments: ' + args.join(' ')); process.exit(1); }
  const key = args[2] + ' ' + args[3];
  const reply = routes[key];
  const die = (m) => { console.error('gh: ' + m); process.exit(1); };
  if (reply && reply.$fail) die(reply.$fail);
  const input = args.includes('--input') ? JSON.parse(fs.readFileSync(0, 'utf8')) : null;
  fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ call: key, input }) + '\n');
  if (reply === undefined) die('Not Found (HTTP 404)');
  if (reply !== null) process.stdout.write(JSON.stringify(reply));
}

// Fake claude: one yes/no question per issue, enough for a deck. Anything else fails.
function fakeClaude() {
  const args = process.argv.slice(2);
  const schema = args[args.indexOf('--json-schema') + 1];
  require('fs').readFileSync(0);
  const out = schema.includes('"cards"')
    ? { structured_output: { cards: [{ id: 'theme', type: 'yesno', q: 'Should it follow the system theme?', why: 'It decides the default.', weight: 3, default: 'yes',
      options: [{ v: 'yes', label: 'Yes', spec: 'Follows the system theme' }, { v: 'no', label: 'No', spec: 'Always starts light' }] }] } }
    : { is_error: true, result: 'not faked' };
  console.log(JSON.stringify(out));
}

function setup(routes = {}) {
  const root = tempDir();
  const bin = path.join(root, 'bin');
  const gh = path.join(root, 'gh');
  fs.mkdirSync(gh);
  script(bin, 'gh', fakeGh);
  script(bin, 'claude', fakeClaude);
  const setRoutes = (r) => fs.writeFileSync(path.join(gh, 'routes.json'), JSON.stringify(r));
  setRoutes(routes);
  const calls = () => {
    const file = path.join(gh, 'calls.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  // A bare "origin" and a clone of it with one commit on main.
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const origin = path.join(root, 'origin.git'), clone = path.join(root, 'clone');
  git('init', '--bare', '-q', '-b', 'main', origin);
  git('clone', '-q', origin, clone);
  git('-C', clone, 'commit', '-q', '--allow-empty', '-m', 'first');
  git('-C', clone, 'push', '-q', 'origin', 'HEAD:main');
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  const writeConfig = (extra = {}) => fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ repo: REPO, repoPath: clone, ...extra }));
  writeConfig();
  const env = { ...process.env, HOME: root, SWIPEPLAN_DATA: data, FAKE_GH_DIR: gh, PATH: bin + path.delimiter + process.env.PATH };
  return { root, bin, data, origin, clone, git, setRoutes, calls, writeConfig, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function until(fn, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function startServer(world, port) {
  port = port || await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...world.env, PORT: String(port) }, cwd: world.root, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const key = (await until(() => /k=([a-f0-9]+)/.exec(out), 'the server to start').catch((e) => { child.kill(); throw new Error(e.message + '\n' + out); }))[1];
  const base = `http://127.0.0.1:${port}`;
  const call = async (route, body) => {
    const r = await fetch(base + route, { method: body ? 'POST' : 'GET', headers: { cookie: 'sp_key=' + key }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const stop = () => new Promise((resolve) => { child.on('exit', resolve); child.kill(); });
  return { base, port, key, call, stop, output: () => out };
}

const issue = (number, title, extra = {}) => ({ number, title, body: 'Details', html_url: `https://github.com/${REPO}/issues/${number}`, author_association: 'OWNER', ...extra });
const ISSUES = `GET repos/${REPO}/issues?state=open&per_page=100&page=1`;

module.exports = { REPO, ISSUES, issue, setup, startServer, until, tempDir };
