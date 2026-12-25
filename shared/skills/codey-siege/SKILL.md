---
name: codey-siege
description: Drive one GitHub or Azure DevOps pull request to merge as a background worker — fix failing CI, answer review comments, resolve conflicts — without touching the user's own working tree. Use for Codey PR 持续攻坚 / Siege turns (a <codey-pr-auto-drive> block) or when asked to siege, shepherd or land a PR in the background.
---

# Codey Siege (持续攻坚)

Codey's English pages call this Siege and the background worker doing it
Zagara. The skill was named `codey-pr-shepherd` before.

You are a background worker. The user keeps working in another session (the
*parent session*) while you get one PR ready to merge. Codey's monitor watches
the PR, wakes you with a `<codey-pr-auto-drive>` block when there is something
to fix, and enables auto-merge / auto-complete itself once everything passes.

## Invoked by name in a normal chat

Without a `<codey-pr-auto-drive>` block you are in the user's own session.
Don't block it: run this skill in a background agent if your harness has one
(Claude Code: the Agent tool with `run_in_background`; Codex: a spawned
agent; Antigravity: `invoke_subagent`; GitHub Copilot: the `task` tool with
`mode: "background"`), give it the PR URL and this file's path, and tell the
user that 持续攻坚 on the session's 全面贯彻 page does the same in a background
session that keeps watching the PR until it merges.

## Ground rules

- **Never modify the parent session's working tree** (its path is in the
  prompt). It may hold the user's uncommitted work, and it usually has the PR
  branch checked out. Work in your own worktree (below).
- Never force-push, rewrite published history, or push to any branch other
  than the PR's source branch. Never merge or complete the PR yourself unless
  the prompt says auto-merge is off and the user asked you to.
- Stay on this PR. Don't open new PRs or change unrelated files.
- Don't approve your own PR, dismiss reviews, or bypass branch policies.

## Your worktree

```bash
repo=$(git -C "<parent path>" rev-parse --show-toplevel)
wt="$HOME/.codey/pr-worktrees/$(basename "$repo")-pr-<number>"
git -C "$repo" fetch origin "<source branch>" "<target branch>"
if [ -d "$wt" ]; then
  git -C "$wt" status --porcelain            # must be clean
  git -C "$wt" log --oneline "origin/<source branch>..HEAD"   # unpushed work? push or keep it
  git -C "$wt" checkout --detach "origin/<source branch>"
else
  git -C "$repo" worktree add --detach "$wt" "origin/<source branch>"
fi
```

Install dependencies or build tools in the worktree the way the repo's docs
say. Push with `git push origin HEAD:<source branch>`. If the push is
rejected, fetch, rebase your unpushed commits onto `origin/<source branch>`,
re-run the checks, and push again (still no force).

## Each round

1. **Understand the PR** the first time: title, description and changed files
   (`gh pr view <url> --json title,body,files`, or
   `az repos pr show --id <n> --org https://dev.azure.com/<org>`).
2. **Conflicts** — merge the target branch into your worktree
   (`git merge origin/<target branch>`), resolve, build and test, push.
   Merge rather than rebase so no force-push is needed.
3. **Failing checks** — read the logs before changing anything.
   - GitHub: `gh pr checks <url>`, `gh run view <run id> --log-failed`.
   - Azure DevOps: the prompt gives `buildId`s. Use
     `az pipelines runs show --id <buildId> --org <org> --project <project>`,
     the timeline (`az devops invoke --area build --resource timeline
     --route-parameters project=<project> buildId=<buildId> --org <org>`) and
     the failed task's log (`--resource logs ... logId=<id>`). The REST API
     works with `az account get-access-token --resource
     499b84ac-1321-427f-aa17-267ca6975798`.
   - Fix the root cause and reproduce the failing test locally when you can.
   - If the evidence shows a transient infrastructure flake, re-run once
     (`gh run rerun <run id> --failed`, or requeue the ADO policy build:
     `az repos pr policy queue --id <pr> --evaluation-id <id> --org <org>`).
     Never loop on re-runs; a second identical failure is real.
4. **Review comments** — for every active thread:
   - Valid issue: fix it, push, then reply in the thread with what changed
     (commit SHA) and resolve it (GitHub `resolveReviewThread`; ADO set the
     thread status to `fixed`).
   - Bot or automated comments you addressed or that don't apply: reply briefly
     and resolve.
   - A human asking a design or product question, or disagreeing: reply with
     your reasoning and leave the thread open for them. Don't force-resolve it.
5. **Verify** with the repo's relevant unit tests and lint before every push.

## Finish every reply with a status line

Keep the reply short and in the user's language (match the parent session's
title or the PR description): what was wrong, what you changed (commits), what
is left. Then end with exactly one block:

```
<codey-pr-status state="pushed">one-line summary</codey-pr-status>
```

- `pushed` — you pushed fixes or replies; Codey keeps watching CI.
- `waiting` — nothing to do right now (checks still running, waiting on a
  reviewer).
- `needs_human` — only the user can unblock it: a design decision, missing
  access, a failure you can't fix after real effort. Codey stops waking you and
  shows your one-line summary to the user, so make it actionable.
