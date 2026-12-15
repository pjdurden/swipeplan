# SwipePlan

Plan GitHub features by swiping.

Your laptop runs a small server next to a clone of one repo. A coding agent on
the laptop (Claude Code, or Codex) turns each issue into a short deck of
decisions. You answer them from your phone, yes or no, a few taps each. The
agent then writes the spec, builds it, reviews it, and waits for you to press
merge.

<p>
  <img src="docs/screens/01-home.png" width="240" alt="Home screen: everything waiting on you">
  <img src="docs/screens/02-question.png" width="240" alt="A yes/no decision card">
  <img src="docs/screens/03-choice.png" width="240" alt="A multiple-choice decision card">
</p>

## Install

You need Node 18 or newer, `git`, the GitHub CLI (`gh`) logged in, and a clone
of the repo you want to plan for.

### With Claude Code

```
/plugin install swipeplan --marketplace pjdurden/swipeplan
```

On Claude Code older than 2.1.275, run `/plugin marketplace add pjdurden/swipeplan`
and then `/plugin install swipeplan@swipeplan` instead.

Then open Claude Code in your repo and say **"set up SwipePlan"**.

### With Codex

Open Codex in your repo and say:

> Install SwipePlan by following https://github.com/pjdurden/swipeplan/blob/main/INSTALL.md

### What setup asks

Either way, the agent asks three things and starts the server:

1. Which repo folder to work in.
2. Which agent does the work: Claude Code or Codex.
3. **How often to look for new questions, in minutes. The default is 10.**

It then gives you two links: one for the laptop, one for your phone (same
Wi-Fi, or Tailscale). You can change all three answers later under Settings.

<p>
  <img src="docs/screens/07-setup.png" width="240" alt="Setup screen">
</p>

### By hand

```
git clone https://github.com/pjdurden/swipeplan
cd your-repo
node ../swipeplan/server.js
```

Open the printed link; the setup screen asks the same three things. Or skip the
screen:

```
node server.js --repo-path /path/to/your-repo --interval 10 --engine claude
```

## How it works

1. **Look for new work** (every 10 minutes unless you chose otherwise). Pulls
   open issues and writes a deck of decision cards for each new one. It also
   picks up new review comments other people left on open pull requests.
2. **Your turn.** The home screen collects everything waiting on you:
   questions, review findings, specs to approve, pull requests to merge.
   "Answer everything" walks through all of it in one sitting. The agent works
   while you are away, and the next round shows up on the next pass.
3. **Planning.** Swipe right for yes, left for no, tap a coloured box for
   multiple choice, or let the agent decide. The deck ends as soon as enough is
   known.
4. **Spec.** The agent writes a spec with a decision diagram: the path the
   change takes, with every point where you made a call and what you chose
   drawn larger than the rest. Approving it starts the build.
5. **Build.** The agent implements on branch `swipeplan/issue-N` in a separate
   working copy, pushes, and opens a pull request.
6. **Review.** A spec reviewer checks the pull request against each decision
   you made. A code reviewer checks the code and sorts the diff into what to
   read, skim, glance at and skip. Anything that needs you becomes a card.
   Reviews from other people on GitHub become cards too, marked with their
   name. A review that is too long for one card is summarised in a few
   plain bullet points, with two or three ways to resolve it to pick from and
   the full text one tap away.
7. **Merge.** Your button, available once every finding is settled.

<p>
  <img src="docs/screens/04-spec.png" width="240" alt="Spec with decision diagram">
  <img src="docs/screens/05-review.png" width="240" alt="Review screen">
  <img src="docs/screens/06-finding.png" width="240" alt="A review finding as a card">
  <img src="docs/screens/08-long-review.png" width="240" alt="A long review, summarised with options">
</p>

## Everything is written down

- Every answer is appended to `~/.swipeplan/log.jsonl`, with what each agent
  run cost.
- Every planning decision goes into one "Planning decisions" comment on the
  issue, kept up to date. The approved spec is posted there too, with a Mermaid
  diagram.
- Every review decision goes into one "Review decisions" comment on the pull
  request.

## Settings

Repo folder, agent and check interval are on the Settings screen. The rest
lives in `~/.swipeplan/config.json` (restart the server after editing):

| Key | Default | Meaning |
|---|---|---|
| `intervalMinutes` | `10` | How often to look for new issues and reviews |
| `maxPerTick` | `3` | Most issues to write questions for per pass |
| `label` | `null` | Only pick up issues carrying this label |
| `associations` | `["OWNER","MEMBER","COLLABORATOR"]` | Only read issues and reviews from these kinds of author |
| `model` | `null` | Model passed to the agent; unset uses the agent's default |
| `mode` | `"github"` | `"local"` runs against any local git repo without GitHub (issues in `~/.swipeplan/local/issues.json`) |

Environment: `PORT` (default 8791), `SWIPEPLAN_DATA` (default `~/.swipeplan`).

## Safety

- The link contains an access key. Anyone who has it can direct the agent on
  your laptop. Keep it private, and do not expose the port to the internet.
- The build and fix agents can edit files and run commands on the laptop,
  inside the issue's working copy. Issue and review text reaches them, so only
  authors with write access to the repo are read by default.
- No spec is built and nothing is merged until you press the button.
- Agent runs are charged to the account your agent CLI is logged into. Writing
  questions for one issue cost about $1 with Claude Code in testing.

## Status

Early. Tested end to end with Claude Code in local mode (questions, spec,
build, both reviews, fixes, merge). Not yet proven: the GitHub calls against a
real repo, and the Codex agent, which is experimental. There are no push
notifications yet, and the server does not restart itself after a reboot.
