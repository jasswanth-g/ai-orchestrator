# todo-brain

Personal MCP server that keeps a **memory bank**: one markdown page per thing
you are working on or building. Each page says what the topic is, where it
stands now, what is open, what was decided and what has happened. The pages
are plain `.md` files, readable and editable in any editor, with or without
Claude.

The same repo runs the agents (Messenger, Investigator, Developer) and their
dashboard. Their work queue and reports stay in SQLite (`brain.db`); there is
no task list or tasks board any more.

```
Outlook / WhatsApp / Teams MCP ─┐
                                ├─► Claude Code ──► todo-brain ──► <work folder>/memory-bank/*.md
                     you ───────┘
ADO / WhatsApp / Teams events ────► agents server ──► brain.db (agent tasks, reports) ──► agents dashboard
```

## A page

```markdown
# TCPL DMS integration

- Status: active
- Updated: 2026-12-07
- People: Nethravathy (TCPL), Kranthi
- Tags: tcpl, dms

## What this is
Two or three sentences for someone who has never seen the topic.

## Where it stands now
The current picture. Rewritten each time, never appended.

## Open
- [ ] Reply to Nethravathy on the beat issue (due 2026-12-07)
  The draft is in Outlook.

## Key facts
- We do not store beats; the order push reads the beat live. _(2026-12-07)_

## Decisions
- **2026-10-26** — Filter on our linked distributors, not the ONDC flag.

## Log
- **2026-12-02** — Order failed on the Monday-beat outlet.

## Files
- `/Users/me/Work/projects/tcpl/plan.md` — Nightly delta pull plan
```

`INDEX.md` in the same folder lists every topic with a one-line summary, the
number of open points and the last update. It is rebuilt on every change.

Hand edits are fine: fix a sentence, tick an open point (`- [x]`), add your own
`## Section`, or drop a new `.md` file into the folder. The tools keep whatever
they find.

## Tools (13)

| Tool | What it does |
|---|---|
| `brief` | Active topics with where each stands and its open points, plus open points due today or overdue |
| `read_topic` | One page in full |
| `write_topic` | Create a topic, or replace its "What this is" / "Where it stands now", status, people, tags |
| `log` | Add a dated log entry, a dated decision, or a key fact |
| `open_point` | Add something still to do or waiting on someone, with an optional due date |
| `close_point` | Move an open point into the log with its outcome |
| `remember_file` | Record where a file or folder lives |
| `search` | Find entries across all pages |
| `save_report`, `get_report`, `list_reports` | Investigation reports, versioned, tagged to the bug and investigation, with your reviews |
| `save_dev_result`, `get_dev_result` | The Developer's results |

Topic status is `active`, `paused` or `done`. Only active topics show in `brief`.

The reply agents (Teams) draw on each topic's "Where it stands now", key facts
and decisions when they draft an answer.

## Setup

```bash
claude mcp add --scope user todo-brain \
  -e TODO_BRAIN_FILES_ROOT=~/Documents/Work \
  -- bun run ~/Documents/GitHub/ai-orchestrator/src/index.ts
```

Restart Claude Code. The pages live in `<TODO_BRAIN_FILES_ROOT>/memory-bank/`;
back up that folder, or put it under git to get history. The agents' data is in
`<TODO_BRAIN_FILES_ROOT>/.todo-brain/brain.db`.

| Env var | Meaning |
|---|---|
| `TODO_BRAIN_FILES_ROOT` | Work folder; relative paths in `remember_file` resolve here, and the bank and the DB live under it |
| `TODO_BRAIN_DIR` | Override the memory bank folder |
| `TODO_BRAIN_DB` | Override the SQLite file path (agent tasks and reports) |
| `TODO_BRAIN_ONLY` | Comma-separated tool names; limits the server to those (agent sessions use it for the report tools) |
| `TODOIST_API_TOKEN` | Use Todoist instead of SQLite for the agents' task store |
| `TODO_BRAIN_DRY_RUN` | `1` = in-memory task store, nothing saved |

## Work folder layout

```
<TODO_BRAIN_FILES_ROOT>/
├─ 00-inbox/      new files land here first
├─ projects/      one folder per project
├─ references/    specs, API docs, field maps
├─ meetings/      notes by date (2026-10-01-tcp-sync.md)
└─ archive/       finished work
```

## Develop

```bash
bun install
bun test
bun run typecheck
```

- New storage backend → implement `src/store/store.ts`, swap it in `src/index.ts`.
- New tool group → add a file in `src/tools/`, list it in `src/tools/index.ts`.
- New channel → nothing to build; see `src/sources/README.md`.
- Structured fields (`source`, `link`, `path`) live in the item description footer (`src/store/meta.ts`).

## Agents server (`bun run agents`)

One process for every agent input: a local event server (127.0.0.1:4320) with a
route per source, plus the WhatsApp bridge as a child process. Each source
catches up on start, so nothing is lost while it was down. No polling.

```
Azure DevOps service hooks ─HTTPS─► tunnel ─┐
                                            ├─► src/agents.ts ─► intake ─► Store (todo-brain)
bridges/whatsapp (child) ─── localhost ─────┘   /hooks/ado, /hooks/whatsapp
```

```bash
bun run agents                                      # then pick WhatsApp chats on the dashboard
bun run ado-hooks create https://<public-host>      # one-time, after the tunnel is up
```

| Env var | Meaning |
|---|---|
| `AGENTS_PORT` | Event server port, default 4320 |
| `ADO` | `off` = no Azure DevOps (default on: startup catch-up even without a tunnel) |
| `ADO_HOOK_SECRET` | Basic-auth password on the ADO service hooks; default a stored secret in `ado-hook-secret` (0600) next to the todo-brain DB |
| `ADO_ORG` / `ADO_PROJECT` | Default `https://dev.azure.com/xavica` / `Qwipo B2B` |
| `WHATSAPP_BRIDGE` | `off` = don't start the bridge |
| `WHATSAPP_WATCH_CHATS` / `WHATSAPP_KEYWORDS` | First-run defaults only; after that the dashboard's **Choose chats & keywords** owns them (`agents-settings.json`). Nothing selected = nothing watched |
| `WHATSAPP_STORE_DIR` | Bridge session + `messages.db`; default the whatsapp-mcp store, so the WhatsApp MCP server keeps reading the same data |

**Dashboard:** `http://127.0.0.1:4320/` — tabs: **Overview** (all agents),
**Messenger** (`/messenger`: ADO + WhatsApp intake, chat picker, ignored bugs,
skipped messages) and **Investigator** (`/investigator`: investigations, reports
and reviews, bugs waiting). It shows each source's status (ADO account,
last catch-up or start error; WhatsApp link state), counts of tasks created /
notes / ignored / errors (kept across restarts, with the date counting began),
the open tasks the agents created with **Replied** / **Mark read** / **Done**, and
for bugs **Add note** (a comment or recommendation, kept in `bug-notes.json` for
the Investigator to use and rewrite — never posted to ADO as-is) and **Ignore**
(closes the task and drops later events; **Restore** from the Ignored bugs list),
the activity feed (`agents-activity.jsonl`, last 500) and the WhatsApp messages
the rules skipped (`whatsapp-skipped.jsonl`, last 100). State files live next to
the todo-brain DB.

### Azure DevOps work items

Only **open work items assigned to me**, of any type (Bug, Task, Story, …).
"Open" is decided per type from ADO's own state categories (Proposed /
InProgress), since the same state name can be open for one type and done for
another. Mentions alone don't create tasks.

| Event | Task |
|---|---|
| An open item is (or gets) assigned to me | created (`<Type> <id>: <title>`, labels `ado-<id>`, the type, `assigned`) |
| Comment / state / assignment change on a tracked item | comment attached; comments add `new-comment`; a reopened item reopens a done task |
| An item I ignored on the dashboard, my own changes, closed items, everything else | ignored |

**Done → Azure DevOps** (`src/ado/transitions.ts`) is **opt-in**. Done on a
dashboard task shows a confirm row with an unticked **Also update Azure DevOps →
<state>** box. Left unticked (the default), only the board task closes and ADO is
not touched. Ticked, the work item moves as in the table below. If ADO refuses,
the task stays open and the reason is in the feed.
Empty required fields are filled with 1. Ignore never touches ADO.

| Type | Done | Developer starts (Developer agent, later) |
|---|---|---|
| Bug | Resolved (Fixed), Completed Work, "ready for retest" comment with the report's checks — QA closes it | Active |
| Bug whose report says works-as-designed / cannot-reproduce / requirement-gap | handed back: Active, assigned to the reporter, the finding as a comment | — |
| Task | Closed, Completed Work kept, Remaining Work cleared (ADO requires it empty) | Active |
| Story | Ready for QA | In Development |
| Issue | Resolved | In Development |

Generating or reviewing a report changes nothing in ADO.

**Add work item** (next to the task list): type a work item ID to put it on the
board. **Assign to me in Azure DevOps** (off by default) first makes you the
assignee. Without it the assignee is left alone and the task is labelled `added`:
Refresh keeps it while the item is open, even though it isn't assigned to you,
and closes it once ADO closes it. Closed items, items on the ignore list and
items already on the board are refused with the reason.

**Refresh** (top bar, every page) runs the catch-up on demand: new open items
assigned to me become tasks, and tasks whose item was closed or reassigned in
ADO are closed with a note saying why. The same runs once on start. WhatsApp's
catch-up runs too. The result shows in the top bar and in Activity.

Only **Bugs** get `to-investigate` and the Investigate button. Auth to ADO uses
the `az login` session. `bun run ado-hooks list | create <url> | delete` manages
the service hooks (updated + commented, all work item types).

### WhatsApp

`bridges/whatsapp` is the whatsmeow bridge from
[lharries/whatsapp-mcp](https://github.com/lharries/whatsapp-mcp) (MIT, see its
LICENSE) plus `forward.go`, which POSTs each live message in watched chats to
`/hooks/whatsapp`. The agents server builds it with Go, starts it, restarts it if
it exits, and refuses to start it while another bridge holds port 8080 — two
clients on one session conflict, so stop the whatsapp-mcp bridge first.

**Connect / re-link:** open `http://127.0.0.1:4320/whatsapp` — link status,
the pairing QR (scan from WhatsApp → Settings → Linked devices), a new QR when
one expires, and Unlink. The page only answers on localhost.

**Bridge API security:** every bridge endpoint (`/api/send`, `/api/download`,
status, QR, pair, logout) requires the `X-Bridge-Secret` header. The secret lives
in `<WHATSAPP_STORE_DIR>/bridge-secret` (0600), created on first start; the agents
server and the WhatsApp MCP server (`whatsapp-mcp-server/whatsapp.py`) read it
from there. A custom header also means a web page can't call the bridge from
your browser.

**AI reading of group context.** Group messages in watched chats that the rules
below would skip go to an AI step instead (live messages only — no AI on old
history). Messages in a chat are collected for ~15 s so a burst is judged once.
The AI first sees the **5 messages before** them; only if it says the context
isn't clear does it get 5 more, and so on, up to 30 — usually one call is
enough. It answers for-me / not, the kind (question, request, issue, decision),
a one-line summary of what's asked of you, and why. For-me → the chat's task is
created or updated (label `ai-<kind>`, the summary in its title and notes);
not → the Skipped list, with the AI's reason. If the AI is unavailable, the
rules' decision stands and the feed says so.

Under **WhatsApp chats** on the Messenger page, each watched group has **What
this group is for** — a line or two in your words (who's in it, what you're
expected to do there). The AI reads it with every decision for that group.

It runs as headless Claude Code on your login (`claude -p`) with no tools, no
MCP and no hooks; it only sees the text it's given. `WHATSAPP_AI=off` turns it
off; `WHATSAPP_AI_MODEL` picks a model (default: your Claude Code default).

**Team members.** On the Messenger page, **Team members** lists everyone who has
posted in your watched groups, named from your WhatsApp contacts (a person's
private id and phone number are matched as one). Tick your Qwipo colleagues, or
add one by phone number. The AI then sees them as `[team]`: a partner's
question a colleague already answered or took isn't put on you (unless the
partner chases again), and a colleague asking you directly is. When a colleague
posts in a chat where your task still `needs-reply`, the task gets their message
as a note and the `team-replied` label — it stays open; you decide.

**Drafts, never replies.** The agents never send WhatsApp messages — no code in
`src/` calls the bridge's send API (a test enforces it). When a 1:1 message for
you arrives (a burst is collected for ~15 s), the AI reads the last 12 messages
of that chat and **drafts** a reply in your voice: short, no invented facts or
dates — when something is unknown it writes a holding reply and says what to
check. The draft waits on the chat's task (`draft-ready`): edit it, **Copy** it,
**Open in WhatsApp** (opens the chat with the draft typed in — you press send),
**Regenerate** or **Discard**. Replying in that chat yourself clears it.
Drafts live in `whatsapp-drafts.json`.

A message is **for me** when it mentions me, replies to me, is a 1:1 chat, or
contains one of `WHATSAPP_KEYWORDS`. One open task per chat (`wa-<chat>`)
collects those messages as comments and carries `needs-reply`; my own reply in
that chat removes it.

## Investigator

**Send to Investigator** is on every agent task:

| Task | Brief | Report |
|---|---|---|
| Bug | repro steps, comments, parent Story's ACs, your notes | root cause + fix |
| Story / Task / Issue | its description, ACs, comments, parent Feature | verdict `plan`: where in the code and how to implement it |
| WhatsApp / Teams task | the conversation on the task + what you say to look into (asked when you send it) | the cause in the code, or the change to make |

Chat tasks have no work item, so they are investigated under minus their task
id (task #92 → `-92`, folder `task-92`, branch `fix/task-92`); reports, reviews
and the Developer work the same, minus the ADO state changes.

Click **Send to Investigator** on a bug task in the dashboard. The agents server gathers
the bug from Azure DevOps into `BRIEF.md` (repro steps, every comment, the parent
Story's description and acceptance criteria, the Feature, and your notes), then
opens a new **iTerm** window running an interactive Claude Code session with
`prompts/investigator.md` as its instructions. Watch it work and type to it any
time. It saves its report to **todo-brain** with `save_report` — not to a file:
every save is a new version tagged to the bug and the investigation, and the
tool's length limits keep it short (2-3 sentence summary, one requirement line,
the fix in plain words, ≤8 **services touched** with one line each, ≤4 tests,
≤4 blocking questions). **Reports carry no code** — no file lists, no
before/after snippets; the Developer finds the exact places. (Older reports
still show their files and code under Evidence.)

**Report & chat** on the Investigator page shows the report (verdict, summary,
fix, services; evidence folded away) next to a **ChatGPT-style conversation**
with the session. The conversation is read from the session's Claude Code
transcript (only what you and Claude wrote — no tool calls); what you send is
typed into its iTerm session without bringing iTerm forward, or resumes the
session in a new window if it was closed. **New tab ↗** opens the same view at
`/report?id=<id>` on its own. **Request changes** sends your text straight into
the conversation (it is also kept in the report's review history); **Approve** and
**Reject** set the status. **Terminal** brings the window back. Any Claude
session can read reports with `get_report` / `list_reports`.

The session's only MCP server is this repo's todo-brain, renamed `reports` and
limited to the three report tools (`TODO_BRAIN_ONLY`) — so a personal allow rule
like `mcp__todo-brain` can't hand it `add_task` or anything else.

Each bug's folder is `<state>/investigations/bug-<id>/` (BRIEF.md, settings.json,
mcp.json, run.sh); the repo knowledge file is
`<state>/investigator/REPOS.md`, seeded once from each work repo's
CLAUDE.md/README.md and extended by the Investigator ("Learned") and by you.

**Read-only by construction** (per-session `settings.json`, `dontAsk` mode —
anything not allowed is refused without prompting):

| Allowed | Refused |
|---|---|
| Read/Grep/Glob in the work repos, its folder, REPOS.md | Edit/Write anywhere in the repos (explicit deny) |
| Edit REPOS.md; the three report tools | Edit in its own folder; any other shell command (`rm`, `touch`, `git checkout`, …) |
| `cd`, `ls`, `git log/show/blame/diff/grep/ls-files`, `az boards work-item show` | `git … --output`, web fetch/search, every other MCP server and todo-brain tool, your hooks |

Your personal Claude Code allow rules (`~/.claude/settings.json`) still apply in
these sessions — keep Bash/Edit allow rules out of it, or they reach the Investigator too.

**Repos to investigate** (Settings & prompts on the Investigator page) lists
every git clone in the repos folder — Azure DevOps, GitHub or other. Tick the
ones to look at: the session can then read only those, its first message names
them, and each gets a REPOS.md entry if it has none. Nothing ticked = every
clone whose origin is the team's Azure DevOps org, with the whole folder
readable (as before).

| Env var | Meaning |
|---|---|
| `INVESTIGATOR_REPOS` | Folder with the git clones, default `~/Documents/GitHub` |
| `INVESTIGATOR_REPO_REMOTE` | With no repos ticked, only clones whose origin contains this are work repos, default `dev.azure.com/xavica` |

ONDC protocol knowledge: not wired yet — the report lists protocol questions it
can't confirm as open questions.

## Developer

On an **approved** Investigator report, click **Start developer** (on the
report, or under "Approved reports ready to develop" on the Developer page).
For each repo the fix touches, the agents server creates a **git worktree** on a
new branch `fix/bug-<id>`, branched from the commit your checkout is on — your
checkout and its uncommitted work are never touched (the brief says if you had
uncommitted changes there that the worktree doesn't include). It writes
`DEV-BRIEF.md` (the approved report, your review notes and comments, the
worktrees), moves the work item to its start state in ADO (Bug/Task → Active,
Story/Issue → In Development) **only if you tick "Also update Azure DevOps"** on
the confirm row (unticked by default), and opens an interactive Claude Code session in
iTerm with `prompts/developer.md`, **in auto mode** (`--permission-mode auto`:
Claude Code approves safe actions itself; the deny list below still applies and
risky actions still ask you). The start mode can be changed on the Developer
page (auto, accept edits, ask, plan).

The Developer implements the fix, runs the repo's type-check/tests/lint, and
records the result with `save_dev_result` (summary, files per repo, each check
and its result). The Developer page shows the result and the **actual diff** of
each worktree next to a **conversation with the Developer** (same chat as the
Investigator's), with **Approve — keep uncommitted**, **Request changes** (your
text goes straight into its conversation) and **Discard** (removes the worktrees
and the fix branch).
**Nothing is ever committed**: after approving, open the worktree folder, review,
and commit it yourself. Then use Done on the task to resolve it in ADO.

Each bug's folder is `<state>/developer/bug-<id>/` (DEV-BRIEF.md, settings.json,
mcp.json, run.sh, and one worktree per repo).

In the default **ask** start mode:

| Runs without asking | Asks you in the terminal | Refused |
|---|---|---|
| Read anywhere in the repos; Edit inside its worktrees; `cd`, `ls`, `git status/diff/log/show/blame/grep/ls-files`; `npm test`, `bun test`, `npx tsc/jest/vitest/eslint`, `pnpm/yarn test`; the three report tools | anything else, e.g. `npm run …` (scripts can deploy), `npm ci` / `bun install` | Edit in your original checkouts; `git commit/push/checkout/switch/reset/rebase/merge/stash/clean/worktree/branch -d/-D/cherry-pick/revert/tag/remote/config`; `rm -rf`; web; every other MCP server; your hooks |

## Agent settings and prompts

Each agent page (Messenger, Investigator, Developer) has **Settings & prompts**:

| Agent | Settings | Prompts |
|---|---|---|
| Messenger | model for WhatsApp triage, drafts and Teams replies | WhatsApp "is it for me?", WhatsApp 1:1 draft, Teams reply/draft |
| Investigator | model; repos to investigate | the Investigator's system prompt |
| Developer | model; start mode (auto by default) | the Developer's system prompt |

The default prompts are the files in `prompts/`. An edit is saved as
`<state>/prompts/<name>.md` (the repo files stay unchanged); **Reset to
default** deletes it. Edits and settings apply from the next run — a session
that is already open keeps what it started with. Model: Claude Code's default,
or `opus` / `sonnet` / `haiku`; for the Messenger, `WHATSAPP_AI_MODEL` /
`TEAMS_AI_MODEL` still apply when the page says default.

## Teams (1:1 only)

New Teams messages are picked up **locally** from the macOS notification
database (Teams posts a notification per message) — no app registration, no
webhook. This needs **Full Disk Access** for the app running the agents (iTerm:
System Settings → Privacy & Security → Full Disk Access, then restart it).
The first run starts from "now"; old notifications aren't replayed. Teams titles
a 1:1 notification with the person's name and a group/channel with the chat's
name, so notifications with a subtitle or "@mentioned", and titles already found
to be group chats (`teams-chat-kinds.json`), are skipped without a Claude call.

For each burst from a person (~20 s), a headless Claude Code call using the
claude.ai **Microsoft 365 connector** finds the chat, reads the recent
conversation and checks your **todo-brain notes** (read-only `recall`):

| Chat | Result |
|---|---|
| 1:1 with someone on **Auto-reply to** (Messenger page), answered from your notes with high confidence | **sent as you** |
| any other 1:1, or not confident | task `Teams · <person>: reply needed` + a draft (edit, copy, open in Teams) — not sent |
| group / meeting chat, notes-to-self | ignored |

Sending is a second, separate call that can only use `teams_send_chat_message`,
and a PreToolUse hook (`src/teams/guard.ts`) blocks it unless the chat id and the
text match exactly what the code approved (no mentions). The read call can't
send at all. Both run in `dontAsk` mode; your own MCP servers (todo-brain,
WhatsApp) are removed from these sessions. `TEAMS=off` turns it off;
`TEAMS_AI_MODEL` picks a model.

What the auto-reply knows comes from your todo-brain memories — add facts with
`remember` (e.g. "Bug 21524 status: with QA for retest") so it can answer them.
