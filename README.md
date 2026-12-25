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

## Notifications

SwipePlan can tell you when something new is waiting: questions, review
findings, a spec to approve or a pull request to merge. Questions for several
issues written in one pass arrive as one message. What you cause yourself in the
app is not announced. Both ways are off until you turn them on under Settings.

**On the device (Web Push).** Open Settings on the phone or laptop and press
"Turn on". Browsers only allow this over HTTPS, or on the laptop itself at
`localhost`; over a plain `http://` address the screen says so and shows no
button. With Tailscale you can get an HTTPS address that only your own devices
can open:

```
tailscale serve --bg 8791
```

Open the address it prints with `/?k=KEY` from your SwipePlan link added to the
end. On an iPhone or iPad, first use Share, then Add to Home Screen, and turn
notifications on from there. Messages are encrypted for your browser before
they pass through its maker's push service.

**A notification URL (ntfy or similar).** Works without HTTPS. Put a URL such as
`https://ntfy.sh/your-secret-topic` in Settings and SwipePlan sends it a plain
POST. That server can read the message, so it holds counts only ("2 issues with
questions"), never titles, the repo name or your link. Pick a topic name nobody
can guess. A login can go in the URL: `https://user:password@ntfy.example.com/topic`.

"Send a test" under Settings tries every way you have set up. A message that
fails is not retried; Settings shows the last error.

## Start again after a restart

By default the server runs until you stop it or the machine restarts. To have it
start by itself, stop the running copy and run:

```
node server.js install-service
```

This is opt-in and undone with `node server.js uninstall-service`, which leaves
your data alone. Add `--dir FOLDER` to only write the file there and look at it.

- **macOS:** a launchd agent, `~/Library/LaunchAgents/com.swipeplan.server.plist`.
  It starts when you log in, not before. If the repo is in Desktop, Documents or
  Downloads, macOS may ask whether `node` can read that folder.
- **Linux:** a systemd user unit, `~/.config/systemd/user/swipeplan.service`.
  It starts when you log in; for a start at boot also run `loginctl enable-linger`.

It is started again if it stops. The current `PATH`, `PORT` and `SWIPEPLAN_DATA`
are saved in the file, so run `install-service` again after changing them or
moving the app. Tokens set only in your terminal (`GH_TOKEN`,
`ANTHROPIC_API_KEY`) are not saved: log in with `gh` and the agent's own command.
Work that was running when the machine stopped shows up as "Needs a retry".
The links are in `~/.swipeplan/server.log`.

## Everything is written down

- Every answer is appended to `~/.swipeplan/log.jsonl`, with what each agent
  run cost.
- Every planning decision goes into one "Planning decisions" comment on the
  issue, kept up to date. The approved spec is posted there too, with a Mermaid
  diagram.
- Every review decision goes into one "Review decisions" comment on the pull
  request.

## Settings

Repo folder, agent, check interval and notifications are on the Settings screen. The rest
lives in `~/.swipeplan/config.json` (restart the server after editing):

| Key | Default | Meaning |
|---|---|---|
| `intervalMinutes` | `10` | How often to look for new issues and reviews |
| `maxPerTick` | `3` | Most issues to write questions for per pass |
| `label` | `null` | Only pick up issues carrying this label. Up to 1000 open issues are read; on a busy repo a label keeps agent costs down |
| `associations` | `["OWNER","MEMBER","COLLABORATOR"]` | Only read issues and reviews from these kinds of author |
| `model` | `null` | Model passed to the agent; unset uses the agent's default |
| `ntfyUrl` | `null` | Notification URL, also on the Settings screen |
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

## Tests

```
node --test
```

No packages, network, login or agent runs needed: the tests use a fake `gh`, a
fake `claude` and temporary folders.

## Status

Early. Tested end to end with Claude Code in local mode (questions, spec,
build, both reviews, fixes, merge). The GitHub calls are tested against a fake
`gh`, and the ones that only read against a public repo; a full run that writes
to a real repo is not yet proven. A notification has gone through Google's push
service to desktop Chrome; phones, Safari and Firefox are not yet tried. The
service files are generated and checked by tests, but not yet proven across a
real restart. The Codex agent is experimental.
