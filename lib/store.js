// Config, persistent state and the append-only decision log.
const fs = require('fs');
const path = require('path');
const os = require('os');

// State lives outside the app folder so reinstalling or updating the app keeps it.
const DATA = process.env.SWIPEPLAN_DATA || path.join(os.homedir(), '.swipeplan');
fs.mkdirSync(DATA, { recursive: true });

const CONFIG_FILE = path.join(DATA, 'config.json');
const STATE_FILE = path.join(DATA, 'state.json');
const LOG_FILE = path.join(DATA, 'log.jsonl');

const DEFAULTS = {
  mode: 'github',          // 'github' (real repo through gh) or 'local' (no network, comments kept on disk)
  repo: null,              // "owner/name"
  repoPath: null,          // absolute path of a clone of that repo on this laptop
  engine: 'claude',        // which coding agent runs the work
  model: null,             // optional model override passed to the agent
  intervalMinutes: 10,     // how often to look for new issues and new reviews, and write questions in bulk
  maxPerTick: 3,           // most issues to generate questions for per sync
  label: null,             // only pick up issues with this label (null = all)
  // Issue text is fed to an agent that can run commands, so by default only
  // issues written by people with write access are picked up.
  associations: ['OWNER', 'MEMBER', 'COLLABORATOR'],
  ntfyUrl: null,           // optional ntfy-style URL that gets a plain POST when something is waiting
};

const readJson = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);

const config = { ...DEFAULTS, ...readJson(CONFIG_FILE, {}) };
const state = readJson(STATE_FILE, { issues: [], lastSync: null });

function writeConfig(changes) {
  Object.assign(config, changes);
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
  fs.chmodSync(CONFIG_FILE, 0o600); // a notification URL can carry a secret topic or password
}

function save() {
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

// Every answer, review decision and job outcome, one JSON object per line.
function log(entry) {
  fs.appendFileSync(LOG_FILE, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
}

const configured = () => !!(config.repoPath && (config.mode === 'local' || config.repo));
const findIssue = (number) => state.issues.find((i) => i.number === Number(number));

module.exports = { DATA, config, writeConfig, state, save, log, configured, findIssue };
