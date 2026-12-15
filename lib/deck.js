// Question decks and specs: pure logic, no I/O. The agent supplies the raw
// deck and raw spec; everything here validates and derives from them.

const THRESHOLD = 0.85; // stop asking once this share of decision weight is settled
const MAX_CARDS = 12;

const str = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30);
const list = (a, max = 12, len = 160) => (Array.isArray(a) ? a.map((x) => str(x, len)).filter(Boolean).slice(0, max) : []);

// Turn whatever the agent returned into a deck the app can rely on.
function validateDeck(raw) {
  const cards = [];
  const ids = new Set();
  for (const c of (raw && raw.cards) || []) {
    let id = slug(c.id) || 'q' + (cards.length + 1);
    if (ids.has(id)) id += '_' + (cards.length + 1);
    let options = (Array.isArray(c.options) ? c.options : [])
      .map((o) => ({ v: slug(o.v) || slug(o.label), label: str(o.label, 40), spec: str(o.spec, 160) || str(o.label, 40) }))
      .filter((o) => o.v && o.label);
    const type = c.type === 'yesno' ? 'yesno' : 'choice';
    if (type === 'yesno') {
      const yes = options.find((o) => o.v === 'yes') || options[0];
      const no = options.find((o) => o.v === 'no') || options.find((o) => o !== yes);
      if (!yes || !no) continue;
      options = [{ ...yes, v: 'yes', label: 'Yes' }, { ...no, v: 'no', label: 'No' }];
    } else {
      options = options.filter((o, i) => options.findIndex((x) => x.v === o.v) === i).slice(0, 4);
    }
    if (options.length < 2 || !str(c.q, 10)) continue;
    const parent = c.when && slug(c.when.card);
    const when = parent && ids.has(parent) && Array.isArray(c.when.in) && c.when.in.length
      ? { card: parent, in: c.when.in.map(slug) } : null;
    ids.add(id);
    cards.push({
      id, type, when, options,
      t: str(c.t, 30) || str(c.q, 30), q: str(c.q, 160), why: str(c.why, 200),
      weight: Math.min(3, Math.max(1, Math.round(Number(c.weight)) || 2)),
      default: options.some((o) => o.v === slug(c.default)) ? slug(c.default) : options[0].v,
    });
    if (cards.length === MAX_CARDS) break;
  }
  return { cards };
}

const cardsOf = (issue) => (issue.deck ? issue.deck.cards : []);
const answerOf = (issue, id) => issue.answers.find((a) => a.card === id);
const findCard = (issue, id) => cardsOf(issue).find((c) => c.id === id);

function applicable(issue) {
  return cardsOf(issue).filter((c) => {
    if (!c.when) return true;
    const a = answerOf(issue, c.when.card);
    return !!a && c.when.in.includes(a.v);
  });
}

function confidence(issue) {
  const cards = applicable(issue);
  const total = cards.reduce((s, c) => s + c.weight, 0);
  const done = cards.filter((c) => answerOf(issue, c.id)).reduce((s, c) => s + c.weight, 0);
  return total ? done / total : 1;
}

// The next question, or null when enough is known to write the spec.
function nextCard(issue) {
  const open = applicable(issue).filter((c) => !answerOf(issue, c.id));
  const forced = open.find((c) => (issue.ask || []).includes(c.id));
  if (forced) return forced;
  return confidence(issue) >= THRESHOLD ? null : open[0] || null;
}

// Every decision in play: what was chosen, by whom, and what was turned down.
function decisions(issue) {
  return applicable(issue).map((card) => {
    const given = answerOf(issue, card.id);
    const opt = card.options.find((o) => o.v === (given ? given.v : card.default));
    return { card: card.id, t: card.t, q: card.q, by: given ? given.by : 'agent', asked: !!given,
      at: given ? given.at : null, answer: opt.label, spec: opt.spec,
      rejected: card.options.filter((o) => o !== opt).map((o) => o.label) };
  });
}

// Merge the agent's raw spec with the decisions into what the app shows.
function buildSpec(issue, raw) {
  const all = decisions(issue);
  const used = new Set();
  const flow = [];
  for (const n of (raw && raw.flow) || []) {
    if (n.kind === 'decision') {
      const d = all.find((x) => x.card === slug(n.card));
      if (!d || used.has(d.card)) continue;
      used.add(d.card);
      flow.push({ type: 'decision', ...d, step: str(n.adds_step, 120) || null,
        files: list(n.files, 6), tests: list(n.tests, 4), out: list(n.cut, 4) });
    } else if (str(n.text, 5)) {
      // The agent sometimes repeats a decision's added step as its own step.
      const prev = flow[flow.length - 1];
      if (prev && prev.type === 'decision' && prev.step === str(n.text, 120)) continue;
      flow.push({ type: 'step', text: str(n.text, 90) });
    }
  }
  for (const d of all) if (!used.has(d.card)) flow.push({ type: 'decision', ...d, step: null, files: [], tests: [], out: [] });
  return {
    summary: str(raw && raw.summary, 240) || issue.title,
    flow, decisions: all,
    files: list(raw && raw.files, 30), tests: list(raw && raw.tests, 20), out: list(raw && raw.out_of_scope, 12),
    assumptions: list(raw && raw.assumptions, 5, 240), risks: list(raw && raw.risks, 4, 240),
    mermaid: toMermaid(flow),
  };
}

// The flow as a Mermaid flowchart, for the GitHub comment (GitHub renders it).
const mm = (s) => String(s).replace(/"/g, '#quot;').replace(/</g, '#lt;').replace(/>/g, '#gt;');
function toMermaid(flow) {
  const L = ['flowchart TD'];
  const chosen = { you: [], agent: [] };
  const dashed = [];
  let prev = null, steps = 0, links = 0;
  const link = (a, b, arrow, label) => {
    L.push(`  ${a} ${arrow}${label ? `|"${mm(label)}"|` : ''} ${b}`);
    return links++;
  };
  for (const n of flow) {
    if (n.type === 'step') {
      const id = 's' + steps++;
      L.push(`  ${id}(["${mm(n.text)}"]):::step`);
      if (prev) link(prev, id, '-->');
      prev = id;
      continue;
    }
    const fx = [n.step && '+ step: ' + n.step, ...n.files.map((f) => '+ file: ' + f),
      ...n.tests.map((t) => '+ test: ' + t), ...n.out.map((o) => '− cut: ' + o)].filter(Boolean);
    const d = 'd_' + n.card, o = 'o_' + n.card, r = 'r_' + n.card;
    L.push(`  ${d}{"${mm(n.t || n.q)}"}:::d${n.by}`);
    L.push(`  ${o}["<b>${mm(n.spec)}</b>${fx.map((x) => '<br/>' + mm(x)).join('')}"]:::o${n.by}`);
    L.push(`  ${r}["${n.rejected.map(mm).join('<br/>')}"]:::rej`);
    if (prev) link(prev, d, '-->');
    chosen[n.by].push(link(d, o, '==>', `✓ ${n.answer} · ${n.by}`));
    dashed.push(link(d, r, '-.->', 'not taken'));
    prev = o;
  }
  L.push('  classDef step fill:#f6f8fa,stroke:#8c959f,color:#57606a');
  L.push('  classDef dyou fill:#dafbe1,stroke:#1a7f37,stroke-width:3px,color:#1f2328');
  L.push('  classDef oyou fill:#1a7f37,stroke:#1a7f37,color:#ffffff');
  L.push('  classDef dagent fill:#fff8c5,stroke:#9a6700,color:#1f2328');
  L.push('  classDef oagent fill:#fff8c5,stroke:#9a6700,color:#1f2328');
  L.push('  classDef rej fill:#ffffff,stroke:#8c959f,stroke-dasharray:4 3,color:#8c959f');
  if (chosen.you.length) L.push(`  linkStyle ${chosen.you.join(',')} stroke:#1a7f37,stroke-width:4px`);
  if (chosen.agent.length) L.push(`  linkStyle ${chosen.agent.join(',')} stroke:#9a6700,stroke-width:2px`);
  if (dashed.length) L.push(`  linkStyle ${dashed.join(',')} stroke:#8c959f`);
  return L.join('\n');
}

module.exports = { THRESHOLD, validateDeck, applicable, confidence, nextCard, decisions, buildSpec, findCard, answerOf, slug, str, list };
