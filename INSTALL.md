# Installing SwipePlan (instructions for a coding agent)

You are installing SwipePlan for the user on this machine. Follow these steps.

1. Get the app. If `~/.swipeplan/app` does not exist:
   `git clone https://github.com/pjdurden/swipeplan ~/.swipeplan/app`
   If it exists, update it: `git -C ~/.swipeplan/app pull --ff-only`
2. Read `~/.swipeplan/app/skills/swipeplan/SKILL.md` and follow it from step 1.
   Wherever it says APP, use `~/.swipeplan/app`.

Do not skip the questions in that file: the user chooses the repo, the agent and
how often SwipePlan looks for new questions (default 10 minutes).
