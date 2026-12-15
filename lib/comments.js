// The Markdown that gets written to the issue and the pull request.

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
const when = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') + ' UTC' : '');
const bullets = (items, empty = '_None._') => (items.length ? items.map((x) => '- ' + x).join('\n') : empty);

// One living comment on the issue: a row is added every time a question is answered.
function decisionLog(issue, decided) {
  const rows = issue.answers.map((a, i) => {
    const d = decided.find((x) => x.card === a.card);
    if (!d) return null;
    return `| ${i + 1} | ${cell(d.q)} | **${cell(d.answer)}** — ${cell(d.spec)} | ${a.by === 'you' ? 'Owner' : 'Agent (owner passed)'} | ${when(a.at)} |`;
  }).filter(Boolean);
  const left = issue.spec ? decided.filter((d) => !d.asked) : [];
  return `<!-- swipeplan:decisions -->
### Planning decisions

Answered in SwipePlan. This comment is updated every time a question is answered.

| # | Question | Decision | Decided by | When |
|---|---|---|---|---|
${rows.join('\n') || '| | _No questions answered yet._ | | | |'}
${left.length ? `\nNot asked (minor, left to the agent's default):\n${left.map((d) => `- ${d.q} → **${d.answer}**: ${d.spec}`).join('\n')}\n` : ''}`;
}

function specComment(issue) {
  const s = issue.spec;
  return `<!-- swipeplan:spec -->
### Approved spec

${s.summary}

**Decisions**
${bullets(s.decisions.map((d) => `${d.spec} _(${d.by === 'you' ? 'owner' : 'agent default'}; ${d.q} → ${d.answer})_`))}

**Flow of the change**

\`\`\`mermaid
${s.mermaid}
\`\`\`

**Files**
${bullets(s.files.map((f) => '`' + f + '`'))}

**Test plan**
${bullets(s.tests)}

**Out of scope**
${bullets(s.out)}

**Assumptions**
${bullets(s.assumptions)}

**Risks**
${bullets(s.risks)}

Approved by the owner in SwipePlan on ${when(issue.approvedAt)}. Implementation has started.`;
}

function prBody(issue, build) {
  const tests = (build.tests || []).map((t) => `- ${t.result === 'pass' ? '✅' : t.result === 'fail' ? '❌' : '⚪'} ${t.name}${t.detail ? ` — ${t.detail}` : ''}`);
  return `${String(build.pr_body || build.summary || issue.title).trim()}

### Checks run by the implementing agent
${tests.join('\n') || '_None reported._'}

Closes #${issue.number}. Built from the spec approved on that issue; planning and review decisions are logged in comments there and here.

🤖 Generated with [Claude Code](https://claude.com/claude-code) via SwipePlan`;
}

// One living comment on the PR: a row is added for every review decision.
function reviewLog(issue) {
  const r = issue.review;
  const rows = r.findings.filter((f) => f.answer).map((f) => {
    const result = f.answer === 'no' ? 'No change' : f.result ? (f.fixed ? 'Changed: ' : 'Could not change: ') + f.result : 'Change in progress';
    return `| ${cell(f.q)} | ${f.reviewer === 'human' ? '`' + cell(f.author) + '`' : f.reviewer === 'spec' ? 'Spec agent' : 'Code agent'} | ${f.risk} | **${cell(f.answer === 'yes' ? f.yes : f.no)}** | ${cell(result)} | ${when(f.at)} |`;
  });
  const open = r.findings.filter((f) => !f.answer).length;
  return `<!-- swipeplan:review -->
### Review decisions

Two agents reviewed this pull request (one against the spec, one for code quality). Their findings, and requests from other reviewers here, were put to the owner in SwipePlan. This comment is updated with every decision.

| Finding | Reviewer | Risk | Owner's decision | Result | When |
|---|---|---|---|---|---|
${rows.join('\n') || '| _No findings answered yet._ | | | | | |'}

${issue.merged ? `Merged by the owner from SwipePlan on ${when(issue.mergedAt)}.` : open ? `${open} finding${open === 1 ? '' : 's'} still waiting for the owner.` : r.findings.length ? 'All findings are settled.' : 'The reviewers raised no findings.'}`;
}

module.exports = { decisionLog, specComment, prBody, reviewLog };
