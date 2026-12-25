---
name: swipeplan
description: Set up and start SwipePlan, the swipe-to-plan app, for a repo on this machine. Use when the user asks to install, set up, start, open or reconfigure SwipePlan.
---

# Start SwipePlan for the user

SwipePlan is a small Node server that runs on this machine next to a clone of one
GitHub repo. The app's code is the folder two levels above this file (the folder
that contains `server.js`). Call that folder APP below.

Follow these steps in order.

## 1. Check what is needed

Run these and stop with a clear explanation if one fails:

- `node --version` must be 18 or newer.
- `gh auth status` must show a logged-in account.
- `git --version` must work.

## 2. Ask the user three things

Ask, do not assume. Offer the default and accept it if they just say yes.

1. **Which repo folder?** Default: the current project folder. It must be a git
   clone whose `origin` is a GitHub repo.
2. **Which agent does the work, Claude Code or Codex?** Default: the one you are
   running in. Only offer an agent whose command (`claude` or `codex`) is
   installed. Tell them Codex support is experimental.
3. **How often should SwipePlan look for new questions, in minutes?** Default:
   10. This is how often it checks for new issues and new reviews and writes the
   next round of questions.

## 3. Start it

If something already answers on port 8791 (`curl -s http://localhost:8791/`
prints a line about the SwipePlan access key), it is already running: skip to
step 4 and tell them settings can be changed from the app's Settings screen.

Otherwise:

```
mkdir -p ~/.swipeplan
nohup node APP/server.js --repo-path "REPO_FOLDER" --interval MINUTES --engine claude-or-codex > ~/.swipeplan/server.log 2>&1 &
```

Wait two seconds, then read `~/.swipeplan/server.log`. If it says "Setup
failed", show the user the reason and fix it with them.

## 4. Hand over

Give the user the two links from the log: one for this machine, one for their
phone (same Wi-Fi, or Tailscale if they use it). Then tell them, briefly:

- The link contains an access key. Anyone with it can direct the agent, so it
  should stay private.
- The agent that builds features can edit files and run commands on this
  machine, inside a separate working copy for each issue.
- Agent runs are charged to the account their agent CLI is logged into.
- The server stops when the machine restarts; asking you to start SwipePlan
  again brings it back with everything intact (state is in `~/.swipeplan`).
  If they want it to start by itself, and only then, stop the copy you started
  and run `node APP/server.js install-service`. `uninstall-service` undoes it.
- Settings has notifications for when something is waiting. On a phone they need
  HTTPS (the README explains `tailscale serve`) or an ntfy-style URL.
