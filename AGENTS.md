# SwipePlan

A dependency-free Node server (`server.js`, `lib/`) and a static phone-first web
app (`public/`). See `README.md` for what it does.

- **Installing it for a user:** follow `INSTALL.md`.
- **Working on the code:** there is no build step and no package to install.
  `node --check` each changed file and run `node --test`. Run a server against a scratch repo with
  `SWIPEPLAN_DATA=/tmp/somewhere PORT=8799 node server.js` and
  `"mode": "local"` in that folder's `config.json` so nothing touches GitHub.
- Agent runs cost money on the logged-in account. Do not start the real
  pipeline in tests unless asked.
