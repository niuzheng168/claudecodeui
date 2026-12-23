---
name: codey-ado-plan
description: Turn the plan agreed in this conversation into Azure DevOps work items — a root item and its child items, with parent and dependency links — after showing the user the tree and getting their OK; also add to an existing root. Use when the user wants a settled feature plan split into, or tracked as, work items (统筹规划, 拆成 work item, 建 ADO 工单, 创建 root work item 和子项, "create the work items for this"). Also use it to ask the user, once and before changing code, whether to create work items first, when such a plan is settled or they say to start on it (开始做), it takes several pull requests or repositories, the project uses Azure DevOps, and no work items cover it yet.
---

# Codey ADO plan (统筹规划)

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
- **Order**: `after` only where the work really can't start or ship before
  the other. What isn't linked can run in parallel. When a whole group waits,
  put it on the group.
- A handful to about 20 items. More usually means steps, not deliverables.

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
    { "key": "design", "title": "Design · …", "description": "Markdown" },
    { "key": "service", "title": "Service · …", "after": ["design"] },
    { "key": "api", "parent": "service", "title": "…", "assignedTo": "someone@contoso.com" },
    { "key": "rollout", "title": "Rollout · …", "after": ["service", 4242] }
  ]
}
```

- `parent`: another item's key; left out, the item sits under the root.
- `after`: keys, or numbers of work items outside the plan.
- `assignedTo` (top level or per item): left out, the signed-in user; `""`
  leaves an item unassigned. Assign others only when the user named them.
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
and assignee; the tree with its order; what would change on items that exist;
and what you left out or weren't sure about. Ask whether to create it, and
whether you should also keep the items up to date as the work goes on (§6).
Apply what they change and check again. If the tree changed in more than
wording, show it again.

## 5. Create

```bash
node <this skill's directory>/plan.mjs create <plan file>
```

Each new item's number is saved to the plan file at once. If the run stops,
fix the cause and run the same command again; it goes on where it stopped. If
it says an item got no answer, look for that item first, as the message says.

Report the root's link and the numbers, and that the 一键全面贯彻 button above
this chat, also on this session's and the project's 全面贯彻 page, carries the
plan out: a child session per item in order, its PRs merged and rolled out
where that applies. That is for the user to press; don't start on the items
yourself unless they ask. When it is pressed, Codey asks this session, on the
side, how each item is best done — by a session here, as an operation, or in
another way the question lists — and what the child sessions have to know, which see nothing of
this conversation. So settle with the user here who does what and what must be
asked first; there is no need to write that note out for them to paste. When the `memory_note` tool is
available, propose the root's link and what it covers as project memory, so
other sessions find it.

## 6. While the work goes on

Linking a pull request to its item is part of opening the PR, for example
`az repos pr create --work-items <id>`, or a hyperlink on the item for a PR on
GitHub or in another organization.

Only when the user said yes to keeping items current: `Active` when work on an
item starts, the `blocked` tag while it waits on a person, `Closed` once its PR
merged and nothing else in it is left. Use the project's own state names. Don't
close the root. While 一键全面贯彻 carries the plan out, it keeps the items
it does current itself.

When the plan changes, add the new items to the plan file (or `read` the tree
into a new one) and go through §4 and §5 again.
