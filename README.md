# Plane CLI

Small Bun + TypeScript CLI for routine Plane operations against any self-hosted (or cloud) Plane instance.

## Prerequisites

Requires [bun](https://bun.sh) on PATH (the bin stub and tests both run on it). With the repo checked out:

```sh
bun run typecheck   # tsc --noEmit over both entrypoints
bun test            # unit tests
```

## Config

Create .env beside plane.ts:

```sh
PLANE_BASE_URL=https://plane.example.com
PLANE_WORKSPACE=your-workspace-slug
PLANE_API_TOKEN=plane_api_...
# optional:
# PLANE_PROJECT=<project-id-or-identifier>
```

.env is ignored by git.

## Usage

```sh
./plane.ts me
./plane.ts projects
./plane.ts members
./plane.ts members jane            # filter by display name or email substring
./plane.ts states --project DEMO
./plane.ts issues list --project DEMO
./plane.ts issues list --project DEMO --open --label BACKEND --assignee jane
./plane.ts issues list --project DEMO --state "In Progress"
./plane.ts issues list --project DEMO --all
./plane.ts issues mine
./plane.ts issues mine --project DEMO
./plane.ts issues mine --assignee jane
./plane.ts issues search "routing" --project DEMO
./plane.ts issues get DEMO-123             # readable text; --json for the full object
./plane.ts issues create --project DEMO --name "Fix login redirect" --description "Loop after OAuth callback" --priority medium --state Todo
./plane.ts issues create --project DEMO --name "Fix login redirect" --description-file ticket.md
./plane.ts issues update DEMO-123 DEMO-124 --state QA --assignee jane
./plane.ts issues state DEMO-123 DEMO-124 "Done"
./plane.ts issues comment DEMO-123 "Verified on **staging**"
./plane.ts issues comment DEMO-123 --file notes.md
./plane.ts issues comments DEMO-123
./plane.ts issues history DEMO-123
./plane.ts issues attach DEMO-123 ./report.csv --project DEMO
./plane.ts issues attachments DEMO-123 --project DEMO
./plane.ts issues attachments DEMO-123 --project DEMO --download ./attachments
./plane.ts issues delete DEMO-123 --project DEMO
./plane.ts issues key DEMO-123
./plane.ts issues advanced-search --json-body '{"query":"routing"}'
```

You can also run commands through Bun:

```sh
bun run plane -- projects
```

Project values can be a project UUID, identifier, or exact project name. State values can be a state UUID or exact state name. An issue given as a key (`DEMO-123`) takes its project from the prefix; `--project` is then optional and, if passed, must match.

`--assignee` takes `me`, a display name, email, full name or UUID; `--label` takes a name or UUID. An exact match wins over a substring, and an ambiguous or unknown name is an error. On `create` and `update` both flags are repeatable and replace the current set.

`issues list` filters (`--state`, `--label`, `--assignee`, `--open`) and `--all` walk every page and filter client-side, because the server ignores these as query parameters. `--state` also accepts a group (`backlog`, `unstarted`, `started`, `completed`, `cancelled`); `--open` leaves out completed and cancelled. Repeated values of one flag match any; different flags must all match. `--per-page` and `--cursor` are rejected next to them.

`issues update` and `issues state` accept several keys or UUIDs. Every issue, state, name and label is resolved before the first write, so a typo changes nothing. If a write then fails it is reported, the rest still run, and the exit code is 1. `--name`, `--description` and `--description-file` take a single issue. With `--json`, one issue prints an object and several print an array.

On `create` and `update`, `--description` is plain text and `--description-file` (`-` for stdin) is Markdown, converted the same way as a comment. Use one or the other. An empty file is refused; `--description ""` clears the description.

`issues comment` takes Markdown as an argument or from `--file` (`-` for stdin) and posts it as HTML; raw HTML in the text is escaped. `issues comments` prints them oldest first.

`issues history` prints an issue's timeline, oldest first: field changes plus comments, which Plane keeps out of its activity feed. A description edit is listed without its text. `--json` prints the raw activity and comment objects in one array; comments are the ones with `comment_html`.

`issues attach` uploads a file as an issue attachment (create record → presigned storage upload → confirm). The MIME type is detected from the file extension, falling back to `application/octet-stream` — Plane rejects an empty type with 400 "Invalid file type". Override with `--type MIME`. Files over the server limit (~5MB by default) are rejected with a 413.

`issues attachments` lists an issue's attachments (id, size, MIME type, name). Add `--download DIR` to save them all into `DIR` (created if missing); the last column then shows the saved path, and `--json` adds a `path` field. Files already in `DIR` with the same name are overwritten. Only the basename of each attachment name is used, and a name repeated within the issue is prefixed with the attachment id. The API key is sent to Plane only — the presigned storage URL is fetched without it.

`issues mine` lists all work items assigned to the authenticated API user across every accessible project. Use `--project` to limit it to one project, or `--assignee` to check another member. This intentionally uses API-key compatible project work-item endpoints and client-side assignee filtering, because Plane's web `/api/workspaces/.../user-issues/...` route is cookie-authenticated and rejects API keys.

## Telegram notifications

`telegram.ts` sends a Markdown report to a Telegram chat, rendered to Telegram HTML (headings/bold → `<b>`, backticks → `<code>`, tables → aligned `<pre>`), split into ≤4096-char messages, with 429 `retry_after` handling and plain-text fallback on parse errors.

Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env` (see `.env.example`). To find your chat id, message the bot once, then:

```sh
bun telegram.ts --updates
```

Send a report (argument or stdin):

```sh
bun telegram.ts --title "Plane digest" "All quiet today."
some-command | bun telegram.ts --title "Plane digest"
bun telegram.ts --chat -100123456 --silent --plain "raw text, no formatting"
```

It is also importable as a module:

```ts
import { sendReport, sendMessage } from "./telegram.ts";
await sendReport(markdown, { title: "Plane digest" });
```

## Confirmation prompts

`issues delete` prompts `[y/N]` on stderr before executing.

Pass `--yes` (or `-y`) to skip the prompt:

```sh
./plane.ts --yes issues delete DEMO-123 --project DEMO
```

In a non-interactive shell (piped or CI), `--yes` is required — the command aborts otherwise.

`issues advanced-search` accepts `--json-body '{...}'`.

## Errors and exit codes

Flags and positional arguments are validated per command — a flag another command owns (e.g. `--limit` on `issues list`) is an error, not a silent no-op. Exit codes: `0` success, `1` runtime/API failure, `2` usage (bad flags, wrong arity), `3` not-found or ambiguous match, `4` missing configuration (env).

## License

MIT
