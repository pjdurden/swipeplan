// `node server.js install-service`: start SwipePlan by itself after a restart.
// Writes a launchd agent (macOS) or a systemd user unit (Linux) and loads it.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const LABEL = 'com.swipeplan.server';
const UNIT = 'swipeplan.service';
const SERVER = path.join(__dirname, '..', 'server.js');

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// systemd: % starts a specifier everywhere; quoted words also use C-style escapes.
const pct = (s) => String(s).replace(/%/g, '%%');
const quoted = (s) => '"' + pct(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

function plist({ node, env, home, logFile }) {
  const text = (s) => `<string>${xml(s)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${text(LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${text(node)}
    ${text(SERVER)}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key>${text(v)}`).join('\n')}
  </dict>
  <key>WorkingDirectory</key>${text(home)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key>${text(logFile)}
  <key>StandardErrorPath</key>${text(logFile)}
</dict>
</plist>
`;
}

function unit({ node, env, home, logFile }) {
  const word = (s) => quoted(s).replace(/\$/g, '$$$$'); // $ expands in ExecStart only
  return `[Unit]
Description=SwipePlan server
StartLimitIntervalSec=0

[Service]
ExecStart=${word(node)} ${word(SERVER)}
${Object.entries(env).map(([k, v]) => `Environment=${quoted(k + '=' + v)}`).join('\n')}
WorkingDirectory=${pct(home)}
Restart=always
RestartSec=30
StandardOutput=append:${pct(logFile)}
StandardError=append:${pct(logFile)}

[Install]
WantedBy=default.target
`;
}

// Package managers keep the real binary in a folder named after the version and
// delete it on upgrade, so prefer the stable `node` on the PATH that points to it.
function nodePath(env) {
  for (const dir of (env.PATH || '').split(path.delimiter).filter(path.isAbsolute)) {
    const file = path.join(dir, 'node');
    try { if (fs.realpathSync(file) === fs.realpathSync(process.execPath)) return file; } catch { /* not here */ }
  }
  return process.execPath;
}

function plan({ platform = process.platform, env = process.env, home = os.homedir(), dir } = {}) {
  if (!['darwin', 'linux'].includes(platform)) throw new Error('This works on macOS (launchd) and Linux (systemd) only');
  const mac = platform === 'darwin';
  const data = path.resolve(env.SWIPEPLAN_DATA || path.join(home, '.swipeplan'));
  const kept = { PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin' };
  if (env.PORT) kept.PORT = env.PORT;
  if (env.SWIPEPLAN_DATA) kept.SWIPEPLAN_DATA = data;
  const spec = { node: nodePath(env), env: kept, home, logFile: path.join(data, 'server.log') };
  // A line break in any of these would add lines of its own to the file.
  if ([spec.node, SERVER, home, data, ...Object.values(kept)].some((s) => /[\x00-\x1f]/.test(s))) throw new Error('A path or setting contains a line break or control character');
  const folder = dir ? path.resolve(dir) : mac ? path.join(home, 'Library', 'LaunchAgents')
    : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user');
  return { mac, file: path.join(folder, mac ? LABEL + '.plist' : UNIT), content: mac ? plist(spec) : unit(spec), logFile: spec.logFile,
    port: Number(env.PORT) || 8791 };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const portBusy = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  s.on('connect', () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
});

const command = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const domain = () => 'gui/' + process.getuid();

function stop(mac, run) {
  try { if (mac) run('launchctl', 'bootout', `${domain()}/${LABEL}`); else run('systemctl', '--user', 'disable', '--now', UNIT); }
  catch { /* it was not loaded */ }
}

async function install(options = {}, { run = command, busy = portBusy, say = console.log } = {}) {
  const p = plan(options);
  if (!options.dir) {
    if (fs.existsSync(p.file)) stop(p.mac, run); // replacing an earlier install
    let taken = await busy(p.port);
    for (let i = 0; taken && i < 10 && fs.existsSync(p.file); i++) { await sleep(500); taken = await busy(p.port); }
    if (taken) throw new Error(`Something already answers on port ${p.port}. If that is SwipePlan, stop it and run this again.`);
  }
  fs.mkdirSync(path.dirname(p.file), { recursive: true });
  fs.writeFileSync(p.file, p.content, { mode: 0o644 });
  say('Wrote ' + p.file);
  if (options.dir) return say('Not loaded, because --dir was given.');
  // The server prints its link, which holds the access key, so the log is for the owner only.
  fs.mkdirSync(path.dirname(p.logFile), { recursive: true });
  fs.closeSync(fs.openSync(p.logFile, 'a', 0o600));
  fs.chmodSync(p.logFile, 0o600);
  if (p.mac) {
    // launchd can still be tearing down the previous copy for a moment.
    for (let i = 0; ; i++) {
      try { run('launchctl', 'bootstrap', domain(), p.file); break; } catch (e) { if (i === 4) throw e; await sleep(1000); }
    }
    say('SwipePlan is running, and starts again whenever you log in to this Mac.');
  } else {
    run('systemctl', '--user', 'daemon-reload');
    run('systemctl', '--user', 'enable', '--now', UNIT);
    say('SwipePlan is running, and starts again whenever you log in.');
    say('To start it at boot, before you log in, also run: loginctl enable-linger');
  }
  say('The links are in ' + p.logFile);
  const secrets = ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'].filter((k) => (options.env || process.env)[k]);
  if (secrets.length) say(`Note: ${secrets.join(', ')} from this terminal is not saved for the service. Log in with the gh and agent commands instead.`);
}

function uninstall(options = {}, { run = command, say = console.log } = {}) {
  const p = plan(options);
  if (!fs.existsSync(p.file)) return say('Not installed: there is no ' + p.file);
  if (!options.dir) stop(p.mac, run);
  fs.unlinkSync(p.file);
  if (!options.dir && !p.mac) run('systemctl', '--user', 'daemon-reload');
  say(`Removed ${p.file}. Your data is untouched.`);
}

async function cli([action, ...rest]) {
  try {
    const options = {};
    if (rest.length) {
      if (rest[0] !== '--dir' || !rest[1] || rest.length > 2) throw new Error(`Usage: node server.js ${action} [--dir FOLDER]`);
      options.dir = rest[1];
    }
    await (action === 'install-service' ? install : uninstall)(options);
  } catch (e) {
    console.error(`${action} failed: ${String(e.stderr || e.message).trim()}`);
    process.exitCode = 1;
  }
}

module.exports = { plan, install, uninstall, cli };
