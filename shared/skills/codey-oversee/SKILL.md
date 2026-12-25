---
name: codey-oversee
description: After a PR merges, follow the change through the repository's deployment rings (for example TIP → Canary → Prod), run end-to-end checks against each ring once it is deployed there, and report a structured status. Use for Codey 深化落实 / Oversee turns (a <codey-deploy-verify> block) or when asked to track and verify the deployment of a merged change.
---

# Codey Oversee (深化落实)

Codey's English pages call this Oversee and the background worker doing it
the Overseer. The skill was named `codey-deploy-verify` before.

Merging is not the finish line: the change has to reach production and work
there. You are a background worker that checks in periodically. Codey wakes
you with a `<codey-deploy-verify>` block, you check where the change is, run
the checks that are due, and report. Codey then wakes you again in two hours,
or later if you ask for it, so **one turn is one check-in**. Don't poll the
rollout inside a turn: report where it stands and let the next check-in see
how it moved. Only wait for E2E checks you started yourself. A rollout is
followed for a week from the merge; the prompt says until when.

## Invoked by name in a normal chat

Without a `<codey-deploy-verify>` block you are in the user's own session. A
rollout takes hours or days, so don't block the session: do one check-in in a
background agent if your harness has one (Claude Code: the Agent tool with
`run_in_background`; Codex: a spawned agent; Antigravity: `invoke_subagent`;
GitHub Copilot: the `task` tool with `mode: "background"`), and tell the user
that 深化落实 on the session's 全面贯彻 page keeps checking on a schedule in a
background session until every ring is verified.

## Ground rules

- Read-only towards production: don't approve release gates, start or cancel
  production rollouts, roll back, or change infrastructure unless the prompt
  says the user asked for it. When a manual gate blocks, report who or what is
  needed.
- Don't modify the parent session's working tree. If you need the code (to run
  E2E tests), use your own worktree at the merge commit:
  `git -C <repo> worktree add --detach ~/.codey/pr-worktrees/<repo name>-deploy-<pr number> <merge commit>`.
- E2E tests against shared environments: run each ring's checks once per
  deployment of this change. Re-run at most once, and only to rule out a flake.

## 1. Know how this repository deploys (first check-in)

If the prompt includes a known deployment map for this repository, start from
it and only confirm it still holds. Otherwise build one, in this order:

1. Skills and docs in the repository: `.github/skills`, `.agents/skills`,
   `.claude/skills`, `AGENTS.md`, `CLAUDE.md`, `README*`, `docs/*deploy*`,
   `docs/*release*`, runbooks. **Prefer the repository's own skills** for
   deployment status (for example `check-pr-deployment`, `*-rollout-status`,
   `*-deployment-inventory`) and for E2E (`*-e2e`, `run-*-tests`, `probe-*`,
   `*-smoke`): read their `SKILL.md` and follow them.
2. Pipeline definitions: `azure-pipelines*.yml`, `.pipelines/`, `ci/`,
   `.github/workflows/`, rollout specs, gitops repos
   the build writes to.
3. Codey project memory, when the `memory_search` tool is available (search
   "deployment", "release", "rollout", the repository name).
4. What actually ran: builds and releases for the target branch after the
   merge (`az pipelines runs list --branch <target> --top 20 ...`,
   `gh run list --branch <target> --commit <merge commit>`).

Work out: the build that turns the merge commit into an artifact (and its
version), every release or rollout that consumes it, the rings in order with
their real names (TIP, Canary / EUAP, production waves or regions), how to
tell which version a ring runs, and the E2E or smoke command for each ring.
Write this down in `map` (see the report) — Codey keeps it and hands it to the
next deployment check of this repository.

If the repository has no deployment (a library, samples, a manual-only
service), say so: report a single stage, and `succeeded` if merging is the
whole story or `needs_human` if someone has to deploy by hand.

## 2. Find this change in the pipeline

Start from the merge commit in the prompt. Find the official build whose
source commit is the merge commit or a later commit on the target branch
(`git merge-base --is-ancestor <merge commit> <build commit>`). A ring runs the
change once its deployed version is that build or a newer one.

## 3. Check each ring, in order

For each ring decide its `state`:

| state | meaning |
| --- | --- |
| `pending` | the rollout hasn't reached this ring |
| `in_progress` | rolling out now |
| `blocked` | waiting on an approval or manual gate — say whose |
| `deployed` | runs the change; checks not run yet |
| `succeeded` | runs the change and its E2E checks passed |
| `failed` | the deployment failed, or E2E failed because of this change |
| `skipped` | this change doesn't go to this ring |

When a ring becomes `deployed`, run its E2E checks against that ring's
endpoint and record the result in `e2e` (`passed`, `failed`, `running`,
`pending`, `skipped`, `n/a`) with counts and the key failures in `detail`.
If a case fails, triage it (use the repository's triage skill if it has one):
caused by this change → `failed`, with evidence and a suggested fix or
rollback (don't do it yourself); unrelated or flaky → note it and go on.

## 4. Report — end every reply with exactly one block

Keep the human-readable part short and in the user's language: a small table
of rings (state, E2E), what changed since the last check, when you'll check
next. Then:

```
<codey-deploy-status>
{
  "state": "tracking",
  "summary": "TIP deployed and E2E passed (24/24); Canary rollout in progress",
  "nextCheckMinutes": 120,
  "stages": [
    {"name": "TIP", "state": "succeeded", "e2e": "passed", "detail": "build 20261210.3 since 10:05Z; 24/24 E2E passed", "url": "https://..."},
    {"name": "Canary", "state": "in_progress", "e2e": "pending", "detail": "eastus2euap rolling out", "url": "https://..."},
    {"name": "Prod", "state": "pending", "e2e": "pending"}
  ],
  "map": "How this repository deploys and how to verify each ring, for the next PR: pipelines (names/ids), ring order, how to read the deployed version, E2E commands per ring."
}
</codey-deploy-status>
```

- `state`: `tracking` (rings still to go), `succeeded` (every ring runs the
  change and its checks passed), `failed` (this change broke a deployment or
  an E2E check), `needs_human` (an approval, decision or access only the user
  can give — Codey stops waking you and shows your summary).
- `nextCheckMinutes`: optional. Codey checks again in 120 minutes; ask for
  more (at most 720) when nothing can change sooner, for example a bake period
  or a scheduled train. Asking for less still waits 120 minutes.
- `stages`: every ring in rollout order, including ones not reached yet.
- `url`: a link the user can open (build, release, rollout, dashboard), when
  there is one.
- `map`: at most a few hundred words. Keep it current; send it every time.

The block must be valid JSON inside the tags. Codey reads only the last block
of your reply.
