// Runs the local coding agent headless and returns its structured answer.
// Uses the agent CLI the user is already logged into; no credentials pass
// through this app.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { config } = require('./store');

// What each kind of job may do on this laptop.
const MODES = {
  // Planning: look at the code, change nothing.
  read: ['--tools', 'Read,Glob,Grep'],
  // Reviewing: read and run commands (tests, git diff) but never edit files.
  review: ['--allowedTools', 'Bash,Read,Glob,Grep', '--disallowedTools', 'Edit,Write,NotebookEdit'],
  // Implementing: edit files and run commands inside the issue's worktree.
  write: ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash,Read,Edit,Write,Glob,Grep'],
};

function runClaude({ prompt, cwd, schema, mode, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--no-session-persistence',
      '--json-schema', JSON.stringify(schema), ...MODES[mode]];
    if (config.model) args.push('--model', config.model);
    const child = spawn('claude', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`The agent took longer than ${Math.round(timeoutMs / 60000)} minutes and was stopped`)); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error('Could not start the claude CLI: ' + e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let res;
      try { res = JSON.parse(out); } catch { return reject(new Error(`The agent returned no result (exit ${code}): ${(err || out).trim().slice(0, 300)}`)); }
      if (res.is_error || !res.structured_output) {
        return reject(new Error('The agent did not finish: ' + String(res.result || res.subtype || 'unknown error').slice(0, 300)));
      }
      resolve({ output: res.structured_output, cost: res.total_cost_usd || 0, ms: res.duration_ms || 0 });
    });
    child.stdin.end(prompt);
  });
}

// Codex only accepts schemas where every property is required, so optional
// fields become "required but may be null".
function strict(schema) {
  if (schema.type === 'array') return { ...schema, items: strict(schema.items) };
  if (schema.type !== 'object') return schema;
  const required = schema.required || [];
  const properties = {};
  for (const [key, value] of Object.entries(schema.properties)) {
    const inner = strict(value);
    properties[key] = required.includes(key) ? inner : { anyOf: [inner, { type: 'null' }] };
  }
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}
const dropNulls = (v) => (Array.isArray(v) ? v.map(dropNulls)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)])) : v);

// EXPERIMENTAL: written from the Codex CLI documentation and not yet run
// against a real Codex install.
function runCodex({ prompt, cwd, schema, mode, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeplan-codex-'));
    const schemaFile = path.join(dir, 'schema.json');
    const outFile = path.join(dir, 'answer.json');
    fs.writeFileSync(schemaFile, JSON.stringify(strict(schema)));
    // Planning only reads. Reviewing runs tests, which may write temp files, so
    // it shares the workspace sandbox with implementing; reviewers are told not to edit.
    const args = ['exec', '--skip-git-repo-check', '--sandbox', mode === 'read' ? 'read-only' : 'workspace-write',
      '--output-schema', schemaFile, '--output-last-message', outFile, '-C', cwd];
    if (config.model) args.push('--model', config.model);
    args.push('-');
    const started = Date.now();
    const child = spawn('codex', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    const done = (fn, value) => { clearTimeout(timer); fs.rmSync(dir, { recursive: true, force: true }); fn(value); };
    const timer = setTimeout(() => { child.kill('SIGTERM'); done(reject, new Error(`The agent took longer than ${Math.round(timeoutMs / 60000)} minutes and was stopped`)); }, timeoutMs);
    child.stdout.resume();
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', (e) => done(reject, new Error('Could not start the codex CLI: ' + e.message)));
    child.on('close', (code) => {
      let output;
      try { output = dropNulls(JSON.parse(fs.readFileSync(outFile, 'utf8'))); }
      catch { return done(reject, new Error(`The agent returned no result (exit ${code}): ${err.trim().slice(-300)}`)); }
      done(resolve, { output, cost: 0, ms: Date.now() - started });
    });
    child.stdin.end(prompt);
  });
}

function run(job) {
  if (config.engine === 'codex') return runCodex(job);
  return runClaude(job);
}

module.exports = { run };
