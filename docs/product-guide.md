# Product guide

[Product overview](../README.md) · [Architecture](architecture.md) · [Contributing](../CONTRIBUTING.md)

See the [quickstart](../README.md#quickstart) for prerequisites and first launch.

## Features


- **Task backlog** — create tasks in the web UI or `corral add`, or import from
  **Jira** (one-way pull via JQL filter + manual search, deduped by issue key).
  Jira subtasks group under their parent; when all children resolve, the parent's
  **Mark done** CTA lights up. A task imported from Jira also drives its ticket's
  **status**, forward only: dispatch → `In Progress`, PR/MR opened → `Code Review`,
  PR shown by Corral as `ready to merge` (gate passed **and** a human approved it)
  → `Ready to merge`, merged → `Done` (names configurable per workflow).
  A new task whose label nearly matches a done task in the same repo is tagged
  a **probable repeat**: the row links to the earlier task, its history says so,
  and the improvement analysis counts repeats (`data_quality.probable_repeats`).
  A task created with the same label as one archived or failed in the last
  24 hours, in any repo or harness, is linked as a **retry** of it
  (`data_quality.retries`). The new-task form warns, without blocking, when a
  code prompt names another registered repo or uses words only that repo's
  past tasks use; **Use <repo>** switches the selection.
  Every task row shows a short **ID** (the first eight characters of its UUID);
  click it to copy the full UUID, so a task can be cited when asking an agent
  to analyse a problem.
- **Merging tasks** — when several tasks ended up on one topic, **Merge tasks…**
  turns rows into checkboxes; pick two or more (same repository, up to 12) and
  **Merge into one task…** creates one `code` task that carries their work. The
  form names it, says in your words what the merge is for, and archives the
  sources by default — a source that is still running is archived with its
  session. The merged description holds your note, then a deterministic digest of
  each source: state and outcome, PR/MR, branch, what was asked, what you added
  while it ran, and the agent's handoff. Nothing is dispatched: read or edit it,
  then dispatch as usual and land the topic as one PR. Sources keep their
  history and PR links and show **merged into …**; the merged row shows
  **merges N tasks** ([ADR 0030](adr/0030-merge-tasks-into-one.md)).
- **Forking and tangents** — two actions on any task (row overflow menu, and on
  the inbox item's task) ([ADR 0034](adr/0034-fork-task-and-tangent-side-thread.md)).
  **Fork task…** creates a second attempt at the same work: a `code` task in the
  same repository that branches from the original's branch, carries the original
  description and its latest handoff, and opens its own PR in a sibling worktree.
  The form names it, says what this attempt should do differently, and lets you
  pick another harness to compare; the original keeps its branch, worktree and PR
  and shows **fork of …**. **Ask a tangent…** answers a side question next to a
  task: a read-only `ops` task on that task's live worktree (or its folder) that
  starts right away and reports the answer to the inbox, so the coding session's
  context stays on the code. The tangent row shows **tangent on …**. Neither
  action changes the source's prompt or session.
- **Agent control (MCP)** — an agent can check what waits next, triage the
  inbox, create an open task, and give an instruction on a task by id or title.
  Seven tools are served over the authenticated HTTP API (`corral_next`,
  `corral_create_task`, `corral_instruct`, `corral_inbox_list`,
  `corral_item_detail`, `corral_snooze_item`, `corral_ack_item`). Creating a
  task never dispatches it, inbox tools never expose raw terminal transcripts,
  and replies to agents or PR merges remain human-owned. Setup and contract:
  [API.md](../API.md#agent-control-mcp), decisions:
  [ADR 0004](adr/0004-agent-control-mcp.md),
  [ADR 0027](adr/0027-mcp-inbox-triage-tools.md). See also
  [OpenBot triage agent guide](openbot-triage-agent.md).
- **Dispatch** — one click. Pick a harness (Claude/Codex/OpenCode) and optionally
  pin an agent, model and reasoning level; blank means omnigent smart-routes.
  Each task gets a fresh git worktree created by omnigent (opt out per task); a
  `review` or `spec` task runs in place, with no branch. Automatic branches are
  `<jira-key>/<short-slug>` for a ticket, `corral/<short-slug>-<task-id>`
  otherwise: whole words only, no mid-word truncation. Antigravity tasks run
  without tool-approval prompts because they have no human at the terminal
  ([ADR 0014](adr/0014-antigravity-permission-bypass.md)), and Corral verifies
  idle Antigravity sessions against local `agy` so active runs stay in
  progress ([ADR 0024](adr/0024-antigravity-local-status-probe.md)).
- **Cleanup** — when a task is done or archived, Corral asks omnigent to release
  its worktree. An open PR keeps it until the PR is merged or closed, because
  the review loop still needs the branch. A periodic pass retries leftovers and
  failed removals; the branch name stays on the task as history ([ADR 0012](adr/0012-terminal-tasks-release-worktrees.md)).
  The session itself survives: it is archived, so the digest or question item
  that reports the work still opens its transcript in Omnigent ([ADR 0040](adr/0040-finished-task-keeps-its-session.md)).
  When a session no longer exists — one deleted before this rule — **Open
  conversation** says so instead of opening a page that reads "session not
  found".
  **Favorites** save a harness/model/reasoning combination, scoped to a
  professional or personal repo context. A favorite on an OpenCode DeepSeek
  model shows a pale red **2× peak** tag during its doubled-rate peak hours
  (01:00–04:00 and 06:00–10:00 UTC, Mon–Fri); the favorite stays gray.
  An optional **pre-PR review step** runs
  a named reviewer (`reviewers` in the config) before the PR opens: a command, or
  a **delegate** — `ocr-claude` / `ocr-codex` hand the review to an
  [`ocr delegate`](https://github.com/alibaba/open-code-review) sub-agent on
  that harness, so a Claude task can be reviewed on the Codex quota and the other
  way round. Delegates need the Claude harness and no explicit agent.
- **Task titles** — leave the title empty and Corral names the task from its
  prompt: the first sentence, cut to about 60 characters, then a short title
  from the `assistant` command when one is configured. A title you type is
  never replaced.
- **Prompt attachments** — drop files on the New task prompt, paste a screenshot
  or pick them: PNG, JPEG, GIF and WebP images, PDFs, and text or code files (up
  to 10 files, 25 MB). They are stored with the task and sent to the agent with
  the first prompt, as session files omnigent hands to the harness.
- **Review tasks** — a task of kind `review` points at someone else's PR/MR and
  runs on any configured harness, Claude or Codex included. The agent reads the
  `fabien-reviewer` skill by name when the harness offers it, otherwise from its
  local skill file. It drafts its review, and publishes only after you approve it
  in the inbox. The task then shows whether the comments were posted:
  `comments published` once you answered the publish question and the agent
  reported done, `comments not published` when you answered `none` or archived
  or acknowledged the question without replying. Corral does not ask again.
- **Action tasks** — the Epic page can create a task of kind `ops`: the agent works
  in the chosen folder with no worktree, branch or PR and reports back to the
  inbox. The folder may hold several repos or none, so it fits requests that need
  context but no source change.
- **Multi-repo spec tasks** — a task of kind `spec` points at a folder holding
  git repos, one sub-project per directory. The agent reads them and reports a
  **plan**: the contract between the sub-projects (each REST endpoint, event,
  schema or config key that crosses a repo boundary, with its owner, consumers
  and delivery order) plus up to 12 sub-tasks, one per repo. The plan lands in
  the inbox; **Approve plan** creates and dispatches the code tasks directly
  (inheriting the spec task's harness settings, and leaving any task whose
  dispatch fails `open` on the Tasks page), re-validating every path
  (inside the folder, a repository root, no duplicate). Each child's prompt
  carries the contract, so the repos cannot drift apart. A spec task reads only:
  no branch, no commit, no PR. Children show a `from <spec title>` badge. The
  New task form's **Folder of sub-projects** field reminds the folder you last used
  — the one this browser submitted, or the newest spec task's folder — and lists
  the other recent folders as chips you can pick.
- **Epics** — a Jira epic and its tickets as an ordered piece of work, across one or
  several repos, over several days. Import it by key on the Epics page: synced child
  tickets appear on the epic board without creating open Tasks rows until launched, Jira "blocks / is blocked by" links become dependencies, and a
  `Repo:` line in the ticket suggests the repo. The page shows what is blocked, ready to
  launch, running, PR-ready or merged, and a summary such as "3/7 merged · 2 testable".
  A task or ticket whose prerequisites are ready waits on the Epics page: nothing is added to the
  inbox and nothing runs until you pick a repository (and a favorite or harness when needed) and click **Create & dispatch** (for a synced ticket) or **Launch** (for an existing task). Assign a **Task favorite** at the top of the epic to run its tasks with that designated conf (harness, agent, model, reasoning, and pre-PR reviewer): applying a favorite updates compatible open tasks and supplies the default conf when new epic tasks are created or launched (per-task overrides remain possible). In the same repo it stacks on
  its prerequisite's branch only when launched. Decision: [ADR 0002](adr/0002-epic-tasks-start-from-epic-page.md).
  The **Ask about this epic** input takes any free-form request — a question, a change to the epic or its design, an action on an existing task, or creating epic or classic Corral tasks — and creates an open `ops` task tracked on the Tasks page, outside the Jira board.
  Its prompt starts with the epic's Jira ticket, summary and link, and at dispatch it receives `skills/epic-request.md` so the agent can determine your intent and interact with the epic and Corral tasks through the Corral API.
  A Jira ticket marked **Killed** is cancelled, not merged: a resync hides it from the Epics page, removes it from the summary and no longer lets it block other tickets. A task whose prerequisite was killed keeps a note on the epic.
  Each epic also has an optional **Autonomous implementation agent** (configured with a working directory, favorite, optional hourly/daily cadence, and persistent context — mirroring KPI monitoring). When run, it discovers implementation steps autonomously, operates through real Corral tasks like a human (creating tasks in the right repository and agent, launching/dispatching unblocked tasks, updating task and Jira statuses, instructing running tasks and refreshing PRs), runs E2E tests when possible, reports problems, missing specs/information and clarification requests on the Epic page, and keeps durable memory in `.corral/epic-<key>-memory.md`. Use the **One-time instruction** form on the Epic page to answer clarifications or steer a single run without saving the message into persistent settings; the agent addresses it and folds durable answers into its memory. A cycle that reports clarifications, problems or missing specs — or that fails — also raises one **inbox escalation** item per epic, so you can answer from the inbox: your reply becomes the next cycle's one-time instruction and starts it. **Escalate to the inbox** on the Epic page sets the policy: *Blockers only* (default), *Every cycle*, or *Off*. A later clean cycle resolves the item by itself; a cycle that is still flagged updates the same item instead of adding another. The **Coordinator favorite** runs the cycle itself, so keep it lightweight (a small model, low reasoning): the agent plans, creates and launches tasks, and reports, while implementation runs on the epic's **Task favorite**. **Max concurrent tasks** (default 3, 1–10) caps how many of the epic's tasks run at once: a launch past it — by the agent or by you on the Epic page — is refused with a queue signal, so the rest wait for a later cycle instead of fanning out, and the Epic page shows the slots in use and why a ready task is waiting. The epic's own spend (coordinator cycles and child tasks, last 7 days) sits under the agent report; the Usage page's **Spend by epic** table lists every epic with spend next to its task slots, with child task spend matched by worktree and coordinator spend estimated from the epic's working directory during each recorded cycle ([ADR 0036](adr/0036-epic-agent-concurrency-and-usage.md)).
  A ticket's `Préconditions` are checked by the agent before it starts. The epic's
  **design** is versioned: publishing a revision writes the current version into the
  Jira epic, marks started tasks **impacted**, and an assistant proposes an
  **amendment** per unstarted task, which you apply (written to the Jira ticket) or
  reject from the inbox. Jira stays the source of truth; Corral only writes its own
  delimited `[corral:begin:…]` blocks. The `epic-brainstorm` skill turns a
  brainstorming into an epic in that format. Use **Remove** on the Epics page to
  remove an epic from Corral (design history, proposed amendments, and autonomous agent
  settings/report) without touching Jira; existing Corral tasks remain detached on the
  Tasks page and the epic can be re-imported by its Jira key later. Vocabulary: [`GLOSSARY.md`](../GLOSSARY.md),
  decision: [ADR 0001](adr/0001-jira-source-of-truth-for-epics.md).
- **Question inbox** — dispatched agents are given `skills/question-report.md`,
  which tells them to POST a clean question via `$CORRAL_URL/api/reports`. Structured
  question batches and permission requests are answered from the item. Acknowledge,
  snooze (1h, 4h, tomorrow) and archive sit on top. An item snoozed twice or
  more shows `snoozed N×`; nothing else happens
  automatically ([ADR 0021](adr/0021-flag-repeatedly-snoozed-items.md)).
  **Snooze → Pick a time…** sets a deliberate reminder instead: an exact time
  and an optional note, on an inbox item or on a task (the same action is in a
  task's overflow menu). It hides the item like a snooze but counts on its own
  `reminder_count`, so a deliberate wait is not read as putting work off
  ([ADR 0032](adr/0033-task-level-reminders-and-agent-waits.md)). Agents can
  park work the same way: `kind: "wait"` on `POST /api/reports` (or a `wait`
  field in an autonomous epic cycle's report) stops the run with a wake-up
  reminder instead of idling or polling, and the epic's next automatic cycle
  waits for it. Archiving a task from the
  inbox also archives its session in Omnigent when it has one; the session leaves
  its repository project, which Corral deletes once no live session remains in
  it (a renamed or configured project is kept). A run that stops without a
  report — a transient error, a mid-run crash, or a plain closing message — is
  retried automatically with backoff (default: 2 retries at 15s / 60s for errors
  and crashes, 1 nudge at 15s for silent stops, 0 retries for fatal auth/billing
  errors), then surfaced as a question item carrying that last message instead
  of sitting "in progress" forever ([ADR 0016](adr/0016-stopped-agent-retry-policy.md)).
  A temporary provider cap (`429`, rate limit, rolling/weekly quota) is not an
  error to escalate: the task is parked as **paused on quota**, probed against
  the provider's own quota snapshots (15m, 1h, 4h, 6h by default) and resumed
  automatically as soon as headroom is back, or escalated to the inbox once the
  pause budget (4 probes, at most 24h) is spent
  ([ADR 0035](adr/0035-quota-aware-pause-and-auto-resume.md)). Both
  reported and captured item text render as Markdown; only the raw context
  drawer stays verbatim.
  The **In progress** tab lists only dispatched tasks whose Omnigent session is
  not stopped, marking each with its run state: **agent running** (working or
  waiting on you), **paused on quota**, or **agent status unknown** when no
  session state is available. Tasks whose session went idle, finished, or failed
  leave **In progress**.
- **Focus view** — **Focus** in the inbox toolbar shows one item at a time
  instead of the queue: the oldest request still waiting unless an item carries
  a note saved before the editor was removed. **Skip** passes on the item in
  front without touching it; **Full queue** returns to the list, which nothing
  else changed. The Next step form and its route are gone, so no new note can be
  written from Corral. Saved notes still clear when the item is answered,
  acknowledged or archived ([ADR 0031](adr/0031-inbox-item-recap-and-handoff.md)).
  Focus mode is remembered in the browser and off by default
  ([ADR 0029](adr/0029-inbox-focus-view.md), from the
  [focus study](superpowers/specs/2026-11-30-inbox-focus-study.md)).
- **PR loop** — Corral watches each task's PR/MR. Review comments, merge
  conflicts, and failing CI checks (bounded to 2 automatic attempts per head
  commit) are pushed back to the agent (`skills/pr-loop.md`). The item turns
  **green** only when threads are answered or resolved, checks pass and the PR
  is mergeable; a fresh PR is **orange** until automated reviews pass. An
  observe-only **risk triage** badge (`routine skim` or `deep review`,
  configurable per repo in `.corral/triage.json`, [ADR 0019](adr/0019-pr-risk-triage-observe-only.md))
  highlights review depth without altering readiness or approvals. When a named
  GitHub check fails on three consecutive observed heads, the PR item also shows
  the check, the abbreviated commits and the available run links. A confirmed
  pass clears the readout; it never changes readiness or the retry budget. This
  is the first experiment from the
  [Liza study](superpowers/specs/2026-11-30-liza-corral-study.md). The same
  spirit applies to the agent's own words: when a done report claims something
  the PR contradicts ("tests pass" with a red check, "docs only" with a code
  change, "no new dependencies" with a lockfile bump), the item body shows a
  `claim vs evidence` line. It is a display of facts Corral already holds and
  never a gate reason. **Force
  refresh** re-checks one PR on demand. A merged PR completes its task and
  archives its items (see the **Archived** tab). An agent's done report does
  not complete a task whose PR is still open: the task stays in progress until
  the PR merges or closes. The task row then shows how it ended: **PR merged**,
  **PR closed**, or **reported** (done with no PR)
  ([ADR 0022](adr/0022-task-outcome-and-keep-open.md)).
- **Pull Requests page** — your own PRs/MRs, review requests, and colleagues' open
  PRs in repos where you can push, on GitHub and GitLab, grouped by repo and
  colored by readiness.
- **Select → new task** — select a passage in a task description and a *New
  task* action hands it to the Tasks page as the prefilled prompt. An active
  plan revision offers its inline *Comment* action instead.
- **Task history** — every task carries an append-only log of what happened to it:
  creation, edits, state changes, each prompt sent to the agent, Jira status
  moves, PR milestones and agent questions. Open it from the *More* menu on the
  inbox detail or the task row (`GET /api/tasks/:id/events`).
- **Redacted evidence export** — the inbox report's *More* menu and the task
  history dialog offer **Copy Markdown**. It strips local paths, credentials and
  raw shell transcripts in the browser, and never includes the verbatim agent
  output drawer. Check the result before pasting it into Slack, Jira or GitHub;
  nothing is uploaded by Corral ([ADR 0028](adr/0028-focused-task-actions.md)).
- **Sessions** — the omnigent sessions Corral knows about, live ones plus the finished ones omnigent archived (the **Live**, **Finished** and **All** chips), with a link out to each and the scheduled orphan diagnosis below.
- **Usage** — Claude Code, Codex, OpenCode Go and Antigravity spend from local session data,
  quota for those agents and Google (from Antigravity) with weekly/monthly exhaustion
  predictions from each agent's current usage curve, cost per done task, spend by epic
  next to each epic's running task slots, PR additions, and GitHub/GitLab API rate limits for the PR loop. The Over time chart splits cost or tokens by agent
  or by model; `#/usage?range=7d&group=model&metric=tokens` opens the model view.
- **Model facts** — a shipped catalog of model facts (retention, quota, cost,
  benchmark scores) shows indicators on the task form.
- **Self-improvement** (`#/improve`) — three analyses, each on demand or on a
  schedule, that dispatch read-only agent tasks in a selected repository and post
  a digest to the inbox. Pick a **Favorite** matching the repository's
  professional/personal context (or leave it on Auto to use the first matching
  favorite). The *improvement analysis* reviews recent
  task and PR activity, including tasks tagged as probable repeats. Above the analyses, *Runs that stopped without reporting*
  shows, per harness, how many dispatched runs ended in an inbox escalation
  (stopped, failed or silent) before and after a pivot date, by default the
  automatic retry of ADR 0016. *Agent time and reviewer time on PRs* splits
  each PR's wait per repository: from dispatch to ready for review (the agent,
  CI and automated reviews), then from ready to merge or close (the human),
  as median and p90. The *engineering skills analysis* suggests learning topics
  and exercises from Corral activity, without inferring proficiency from delegated
  work. The *skills analysis* compares the skills installed on
  this machine with the last 90 days of Claude Code and Codex sessions, flags
  skills that look obsolete and proposes new ones with draft `SKILL.md` text.
- **Notifications** — in-app + desktop, for new actionable items only.
- **Metrics** — every event (created/dispatched/replied/resolved/…) is recorded
  (`/api/metrics/summary`).
- **Offline mode** — a service worker caches the app shell and the last-known API
  responses, so the inbox opens on a flaky connection showing cached data. An
  offline banner shows when you are disconnected.
- **Layout** — the sidebar collapses to icons, and the sidebar and the inbox list
  resize by dragging the divider or with arrow keys (Shift for bigger steps,
  Enter to reset); widths and the collapsed state persist per browser.
- **Theme** — warm paper (light, the default) or slate (dark, close to
  omnigent's dark palette). The button in the sidebar footer flips between them
  in one click; Settings also offers System, which follows the OS. The choice
  persists per browser and is applied before first paint.

Pages are hash-routed: `#/inbox`, `#/tasks`, `#/pulls`, `#/sessions`, `#/usage`,
`#/improve`, `#/settings`, `#/errors`.

## Development and CLI

Dev mode (API + Vite with hot reload):

```sh
npm run serve            # terminal 1
npm run dev:web          # terminal 2 → http://localhost:5173
```

Server code changes need a server restart; `npm run build` is enough for UI
changes.

CLI (talks to the running server):

```sh
node server/cli.ts add "Fix flaky upload test" --repo ~/work/api --prompt "…" --target claude
node server/cli.ts status
```

An agent can use the same server through MCP. Register the HTTP endpoint once;
it uses the Corral token and needs no second process or dependency:

```sh
token=$(node -p "JSON.parse(require('node:fs').readFileSync(process.env.HOME + '/.config/corral/config.json')).token")
claude mcp add --transport http corral http://127.0.0.1:4787/api/mcp \
  --header "Authorization: Bearer $token"
```

Then say, for example, "create a Corral task to fix the flaky upload test",
"what's next in Corral?" or "tell the upload test task to cover retries". The
agent sees `corral_create_task`, `corral_next` and `corral_instruct`; each tool
answers in one short line. It cannot dispatch a task, answer an inbox question
or merge a PR. Use a LAN address only if you accept that anyone on that network
with the token can use the whole API, not just these tools.

## Prompts

Corral tells each agent what to do through short prompt conventions. **Every
prompt it sends — the injected `skills/*.md` conventions, the PR-loop messages,
and Corral's own assistant calls — is listed in [`docs/prompts.md`](prompts.md)**:
what it says, when it is sent, and which placeholders get substituted. Start
there before changing agent behaviour.

A task of kind `review` gets `skills/review.md` instead of the finish flow and
the PR loop (it must not commit or push); a `spec` task gets `skills/spec.md` and
reports a plan instead of a PR.

## Configuration

`~/.config/corral/config.json` (generated on first run). The Settings page edits
the common keys; the file wins on restart.

| Key | Default | |
|---|---|---|
| `port` / `host` | `4787` / `127.0.0.1` | localhost; shared access token, no per-user authorization |
| `token` | generated | shared by web cookie + CLI + agent reports |
| `omnigent` | `{baseUrl: http://127.0.0.1:6767, token, hostId, agents, localProviders}` | the agent backend; `agents` maps a harness id to an omnigent registration/harness, `localProviders` lists local model servers to probe |
| `agents` | `claude`, `codex`, `opencode` | harnesses offered in the UI |
| `assistant` | `["claude","-p","{prompt}"]` | Corral's own LLM calls (summaries, improvement analysis) |
| `jira` | `{baseUrl, email, token, jql, statuses?}` | email + API token (Basic); `statuses` maps stage → Jira status name (`to_do`, `in_progress`, `code_review`, `ready_to_merge`, `done`), blank disables a stage |
| `favorites` | `[]` | saved harness/agent/model/reasoning combos, with a context and an optional reviewer |
| `reviewers` | `cubic`, `ocr`, `ocr-claude`, `ocr-codex` | named pre-PR reviews: `{name, command}` (`{base_branch}` is substituted) or `{name, delegate: "claude" \| "codex"}`. The defaults only apply while `reviewers` is absent from your file: once saved from Settings the list is yours, so add `{"name": "ocr-codex", "delegate": "codex"}` by hand. Needs the `ocr` CLI (open-code-review ≥ 1.9, for `--format json`) on the host |
| `models` | `{}` | overrides merged over the shipped model facts catalog |
| `usage.prices` | `{}` | price overrides (USD/MTok) by model id or `prefix*` |
| `stoppedRetry` | `{maxAttempts: 2, delaysSec: [15, 60], silentStopAttempts: 1, quotaPauseAttempts: 4, quotaPauseDelaysSec: [900, 3600, 14400, 21600], quotaPauseMaxSec: 86400}` | automatic retries/nudges when a dispatched task's session stops without reporting before escalating to the inbox; quota/rate limits are parked and probed on `quotaPauseDelaysSec` instead, escalated after `quotaPauseAttempts` probes or `quotaPauseMaxSec` |
| `workspaceRoots` | `~/workspace` | directories scanned for git repos |
| `worktreesDir` | `~/.herdr/worktrees` | legacy; omnigent now creates worktrees |

Env overrides: `CORRAL_PORT`, `CORRAL_HOST`, `CORRAL_TOKEN`, `CORRAL_DATA_DIR`.

## Interview tasks

Choose **Grill me** to interview about an idea, and tick **With docs** when the agent should also record domain decisions while it interviews. The working directory can be any folder or git repository; registered repos are suggested. Without docs, the agent runs in place and changes no files. With docs, a git repo gives the agent a worktree and a PR for the documentation changes; a plain folder is edited in place and reported in the inbox without a PR. [ADR 0009](adr/0009-interview-working-directory.md). The inbox shows an **Answer questions** button on each reported round; the card opens in a modal over the detail pane. Use **Previous** / **Next**, the question markers, or swipe sideways to move between questions. Each card scrolls on its own if the question or its choices are long. Answer every question, then send the round together; the modal closes and the agent continues with the next round. Acknowledged rounds keep a **View questions** button for a read-only look at the card. Corral reads the round's Markdown to build the cards: lettered answers (`A.`, `(a)`) become choices, a numbered list the question introduces stays as context above them, and a sub-list indented under one choice belongs to that choice.

## Roadmap

- **next** — routing suggestions (quota headroom + editable rules)
- **later** — auto-dispatch queue, agent-fed intake, remote machines, fuller
  Jira sync (comments back)

## KPI monitoring

Open [KPI](#/kpis) and choose **KPI 1** or **KPI 2**. Both start empty.
Give the metric a name and describe its calculation, what to include and its
reporting window. Add a display unit and references to expected connectors,
dashboards or queries when known. Save the definition to name the tab.

Choose the working directory the agent reads from. Any absolute folder works,
git repository or not; the session runs there directly, without a worktree.
Registered repositories are suggested and decide which favorites are available
(an unregistered folder uses professional favorites). KPI sessions join the same
Omnigent project as other sessions for that folder; an unregistered folder uses
its path as the project name. Pick a favorite to supply
the harness, agent, model and reasoning; add one in Settings if needed, with
read-only connector access. Save the settings and use **Run now**, or set
**Hourly** or **Daily** for automatic analysis. On a wide screen the settings
stay beside the report: drag the divider, or focus it and use the arrow keys,
to change the pane width; **Save settings** and **Run now** stay in view while
you edit. On a narrow screen the form moves below the report. Scheduling
starts off.
Corral and the Omnigent runner must stay online for unattended cycles. After
a restart Corral resumes checking the active session or starts a due cycle.

Each tab shows the last report, measurement window and evidence, missing
data, product questions and proposals. Report text uses Markdown, so agent
findings keep their headings, lists, emphasis, code and links. The last
sourced value stays visible if a newer cycle lacks a measurement. Use **Persistent context** in the settings pane for standing product context or constraints saved across every cycle, and use **One-time instruction** to answer product questions or steer a single analysis without saving the message into settings; the agent addresses it and folds durable answers into its memory. The next cycle reads the prior report and research memory. The durable memory is a file in the working directory: `.corral/kpi-1-memory.md` or `.corral/kpi-2-memory.md`. Corral creates it, the agent updates it during a cycle, and the page shows a bounded copy. Once the file has notes it is the source for the next cycle.
**Draft task** opens the editable Tasks form for a proposal.

Set an optional **Goal**: a target value in the KPI unit, whether the KPI
must end at least or at most there, a deadline, and why it matters. The last
measured value becomes the baseline; without one, the next sourced measurement
does. The Goal panel shows how far the KPI is from the target, the share of the
way done since the baseline and the measurement history against the target.
Each cycle the agent says whether the KPI is on track for the deadline and
reviews the goal itself (realistic, ambitious, unrealistic or not measurable).
Clearing the target removes the goal and its baseline.

Changing the calculation or unit starts a fresh report, memory file, last measurement and measurement history for the slot.
Edits to the name, sources, product context and goal preserve the current research.

**Build team artifact** turns the saved reports into a private Claude artifact for a team update. Choose a one pager to share ahead of the meeting or slides to present live. The first four sections tell the core story — current value, evolution and why, work and impact, and next steps. You can also add goal and trajectory, data confidence, decisions needed, risks and blockers, or a short methods note; the first three are on by default. An optional audience note steers the tone. Corral starts a Claude task, and its link to the artifact appears in the inbox. Run an analysis first: with no report there is nothing to summarise. The artifact is a snapshot; build another one after the next cycle if the numbers changed.

## Benchmarks (`#/benchmarks`)

Compare saved **Favorites** or ad-hoc harness/model/reasoning configurations on curated replay suites of your own Corral tasks:

- **Pin to benchmark suite…** in a completed `code` task's overflow menu (`#/tasks`) snapshots its prompt, attachments, repository path, pinned `base_sha`, and reference merged PR diff into SQLite so suites never drift. You can also add custom synthetic tasks and configure per-repo default check commands.
- **Runs** executes each candidate unattended in a throwaway detached git worktree at `base_sha`, runs deterministic verification checks (`Checks: PASS / FAIL / NONE`), and tracks wall time and token/USD cost. **Concurrency** above 1 spreads attempts over harness/provider/model lanes before it stacks one, so parallel attempts spend different rate-limit budgets; a run on a single configuration still uses every slot ([ADR 0043](adr/0043-benchmark-lane-aware-concurrency.md)). Runs mark `interrupted` on server restart for manual **Resume**, and `quota_limited` attempts can pause that configuration's queue (its queued attempts are cancelled at once).
- **Blind Multi-Judge Panel** scores each non-empty diff on a fixed 4-dimension rubric (`correctness` 40%, `completeness` 25%, `code_quality` 20%, `tests` 15%), capping composite scores at 40/100 when deterministic checks fail and flagging judge disagreement (>20 pts). Use **Re-judge** to re-score saved diffs after updating the judge panel. If one judge errored (for example `Judge timed out`), use **Retry judge** on that judgment in the attempt detail to re-run only that judge and recompute the attempt score.
- **Leaderboard** shows the conf × task matrix with cell drill-down (diff, check output, per-judge rationales) and **Copy Markdown table**.
