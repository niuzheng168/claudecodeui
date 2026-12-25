---
name: codey-brood
description: Turn the plan agreed in this conversation into Azure DevOps work items — a root item and its child items, with parent and dependency links — after showing the user the tree and getting their OK; also add to an existing root. Use when the user wants a settled feature plan split into, or tracked as, work items (统筹规划 / Brood, 拆成 work item, 建 ADO 工单, 创建 root work item 和子项, "create the work items for this"). Also use it to ask the user, once and before changing code, whether to create work items first, when such a plan is settled or they say to start on it (开始做), it takes several pull requests or repositories, the project uses Azure DevOps, and no work items cover it yet.
---

# Codey Brood (统筹规划)

Codey's English pages call this Brood and the one doing it Abathur. The skill
was named `codey-ado-plan` before.

A feature was discussed in this session and its plan is mostly settled. Write
the plan down as a tree of work items: one root for the feature, one item per
piece of work, and links that say what waits for what. People, delivery boards
and later sessions then work from the same plan, and Codey draws it as a flow
graph (流程图) on its 全面贯彻 page.

`plan.mjs` beside this file does the Azure DevOps part. It needs Node and an
`az login` on this machine. If it reports no usable sign-in, ask the user to
run `az login`; don't ask for a token.

## Ground rules

- **Nothing is created before the user has seen the exact tree and said yes.**
  Asking for this skill is not that yes. Creating items notifies people and
  they can't be fully undone, so show the final tree, then wait.
- Plan only what was agreed. Something a feature like this usually needs but
  nobody mentioned (rollout, docs, API specs, samples, monitoring) is a
  question to the user, not an item.
- Don't edit, close or re-parent existing items. The script only adds missing
  links and tags to them, and `check` lists each one.
- **The user decides on what the tree says, so it has to be true.** Check
  every fact the decision rests on — who is affected, what something can read,
  write or delete, what changes in production — in the code or the live
  system, and name the source in the description. Mark what you could not
  check. When it turns out wrong later, tell the user before anything goes
  live on it.
- Write titles and descriptions in the language of the titles `context` shows,
  or the conversation's when it shows none.

## Asking about it yourself

When a plan is settled in the conversation, or the user says to start on it,
ask once, in one line and before changing code, whether to create the work
items first. For example: 这个方案要分几个 PR 做，要不要先做统筹规划，在 ADO 拆成 work item 再开始？

Ask only when all of these hold:

- it takes several pull requests, or more than one repository;
- the project uses Azure DevOps: an Azure Repos remote, or work items the
  user, the repository's docs or the project memory mention;
- no work item covers the plan yet, and this session wasn't started from one.

On a no, or if the user just goes on, start the work and don't ask again in
this session. On a yes, continue below; the tree still needs its own OK.

## 1. Where it goes

Organization, project, area path and iteration, in this order: what the user
said; the existing root, if they gave one; the repository's docs and Codey
project memory (`memory_search`, when available); the repository's Azure
Repos remote. Then look at what the user's own items use:

```bash
node <this skill's directory>/plan.mjs context <organization>/<project>
```

Take its most common area and iteration unless the conversation says
otherwise. If two organizations or projects are equally plausible, ask.

Search for a root that already stands for this feature before planning a new
one (`az boards query --org https://dev.azure.com/<organization> --wiql "..."`
on words of the title). When there is one, build on it:

```bash
node <this skill's directory>/plan.mjs read <work item URL> <new plan file>
```

## 2. Split the plan

- **Root**: the feature, usually a `Feature`. Its description holds the goal,
  the scope, what was decided and why, what is out of scope, and links to the
  design. Someone who wasn't in this conversation has to understand it.
- **Leaf**: work one person or one session finishes and someone can check.
  Usually one pull request in one repository, or one rollout step. Split a
  leaf that spans repositories; merge leaves that would ship in one PR.
- **Group**: an item with children, when several leaves belong to one service
  or stage. Most plans need two levels; six is the limit.
- Use `Task` below the root unless the project does it differently.
- **Title**: area or repository first, then ` · `, then the result:
  `Checkout · api: retry failed payments`.
- **Description** of a leaf: what to do, where (repository, component), how
  to tell it is done, and decisions from the conversation it depends on. A
  session may start on it later with nothing but this text and the root's.
  Say so when a step is for a person, such as approving a release.
- **No angle brackets** around placeholders: Azure DevOps takes `<commit>` for
  HTML and drops it, in code too. Write `{commit}`. `check` finds them.
- **How it is done** (`how`, with the reason in `howWhy`): one of the ways the
  `plan_run` tool lists with `ways`. Code goes the way marked `forCode`; done
  otherwise it needs a reason the user can judge, such as needing their own
  sign-in or this machine. What the user said about it comes first. Leave both
  out when there is no `plan_run`.
- **Order**: `after` only where the work really can't start or ship before
  the other. What isn't linked can run in parallel. When a whole group waits,
  put it on the group.
- A handful to about 20 items. More usually means steps, not deliverables.

When something in the plan goes live, find these out while planning; each one
has stopped a plan halfway:

- whether what runs in production is what `main` holds now, and how to tell;
- who may approve and merge there, which kinds of merge the branch allows, and
  which checks and scans the organization adds to a pipeline by itself;
- whether the pipeline starts what it built, or only builds it;
- how a change is checked where it runs, and with whose sign-in when that is
  behind one;
- how it is taken back.

What the answers ask for is part of the description, or a question to the user.

## 3. Write the plan file

Keep it outside every repository: `~/.codey/ado-plans/<short name>.json`.
It is also the record of what was created, so don't delete it.

```json
{
  "organization": "contoso",
  "project": "Platform",
  "areaPath": "Platform\\Checkout",
  "iterationPath": "Platform",
  "root": { "type": "Feature", "title": "…", "description": "Markdown" },
  "items": [
    { "key": "design", "title": "Design · …", "description": "Markdown", "how": "local", "howWhy": "…" },
    { "key": "service", "title": "Service · …", "after": ["design"] },
    { "key": "api", "parent": "service", "title": "…", "assignedTo": "someone@contoso.com" },
    { "key": "rollout", "title": "Rollout · …", "after": ["service", 4242], "how": "operate", "howWhy": "…" }
  ]
}
```

- `parent`: another item's key; left out, the item sits under the root.
- `after`: keys, or numbers of work items outside the plan.
- `assignedTo` (top level or per item): left out, the signed-in user; `""`
  leaves an item unassigned. Assign others only when the user named them.
- `how`, `howWhy`: see §2. `until`: how far its pull requests go — `merge`,
  `rollout` when merging deploys it, `deployed` when what waits for it needs it
  deployed. These are for the user and for `plan_run`; Azure DevOps gets none.
- `source`, `why`: the item this one came out of (its number, or its key when
  it exists) and what it is needed for, for work that turned up later.
- `type`: `Feature` for the root and `Task` below it by default.
- `tags`: the root is tagged `autopilot` by default, which delivery boards
  use to find it. `[]` turns that off.
- `fields`: other fields by reference name, when the project requires them.
- `id`: an item that exists. Set it to build on it.

## 4. Check, show, ask

```bash
node <this skill's directory>/plan.mjs check <plan file>
```

It finds missing parents and circles, and has Azure DevOps validate every new
item without saving it. Fix what it reports.

Then show the user in one message: the organization, project, area, iteration
and assignee; the tree with its order, and how each item is done and why; what
would change on items that exist; and what you left out or weren't sure about.
Ask whether to create it, and what comes then: that you start 一键全面贯彻 on it
right away, or that they do later. Only when nothing carries the plan out, ask
whether you should keep the items up to date as the work goes on (§6).
Apply what they change and check again. If the tree changed in more than
wording, show it again.

## 5. Create

```bash
node <this skill's directory>/plan.mjs create <plan file>
```

Each new item's number is saved to the plan file at once. If the run stops,
fix the cause and run the same command again; it goes on where it stopped. If
it says an item got no answer, look for that item first, as the message says.

Report the root's link and the numbers. When the `memory_note` tool is
available, propose the root's link and what it covers as project memory, so
other sessions find it.

**Carrying it out** is 一键全面贯彻: a child session per item in order, its PRs
merged and rolled out where that applies. Don't do the items yourself unless
the user asks. It starts on the user's word:

- They said to start, here or with their OK of the tree: call `plan_run` with
  `start`, the `root` and `items` that `create` printed, their words in `said`,
  and in `note` what the child sessions must know, which see nothing of this
  conversation — who does what, what was agreed and need not be asked again,
  what has to be asked first, known traps. Don't send them to the button too.
- They didn't: say that a word here starts it, or the button above this chat
  and on the 全面贯彻 pages. When they press it, Codey asks this session, on
  the side, for the same things. So settle here who does what.

## 6. While the work goes on

Linking a pull request to its item is part of opening the PR, for example
`az repos pr create --work-items <id>`, or a hyperlink on the item for a PR on
GitHub or in another organization.

Only when the user said yes to keeping items current, and nothing carries the
plan out: `Active` when work on an item starts, the `blocked` tag while it waits
on a person, `Closed` once its PR merged and nothing else in it is left. Use the
project's own state names. Don't close the root.

While 一键全面贯彻 carries the plan out:

- Codey starts what is next, drives the PRs, keeps the items current and tells
  this session once when something changed. This session only leads. Write no
  scripts or loops that watch items, PRs or sessions: Codey does, and has the
  session go on that waits. `plan_run` with `status` says where everything is.
- What Codey says joined the run did so by the user's own rule. Take note of it;
  don't look into it, and don't ask whether they want it.
- **More work turns up**: the plan says it first, then somebody does it. Add
  it to the plan file with `source` and `why` (or `read` the tree into a new
  file first), and to the item it came out of an `after` on it when that one
  isn't finished without it. `check`, `create`, then `plan_run` with `add` and
  what was printed. When the agreed goal needs it, do this without showing
  the tree again and tell the user afterwards. Ask first when it goes beyond
  that goal, or changes production, costs money or deletes something.
- **The user decides something for all of it**: `plan_run` with `note` and
  their words in `said`; the sessions at work hear of it too.
- What one item's session has to know goes to it with `send_message`, with the
  user's words in `said` when they decided it. Then it need not ask them again.

When the plan changes and nothing carries it out, add the new items to the plan
file (or `read` the tree into a new one) and go through §4 and §5 again.
