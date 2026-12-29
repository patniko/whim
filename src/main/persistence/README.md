# How whim stores a workspace

A workspace is an ordinary folder. The Markdown files in it are the user's
documents. Everything else whim has to remember goes into an **event log**, and
a SQLite **cache** built from that log answers every query.

| Where | What | Synced by Git |
|---|---|---|
| `<space>/canvas.md`, `<space>/*.md` | A space's canvas and its pages. The text lives only here. | yes |
| `<space>/uploads/` | Files added to a canvas | no |
| `.whim/archive/<space>/` | The folders of completed spaces | yes, without uploads |
| `.whim/events/` | The event log | yes |
| `.whim/subagent-content/` | Long texts that events refer to by file name | yes |
| `.whim/spaces.db` | The cache | no |
| `.whim/db.fingerprint.json` | Which log files the cache was built from | no |

All of it is read and written in one worker thread (`storage-worker.ts`), one
command at a time. `storage.ts` is the way in from the main process.

## The event log

```
.whim/events/
  snapshot.jsonl            what older segments said, folded together
  snapshots/<sha256>.jsonl  parts of a snapshot over 25 MB
  2026-05/events-001.jsonl  one JSON object per line; a new file starts after 25 MB
```

Each line is `{ ts, op, data }`. `eventlog.ts` writes and replays them.

| `op` | `data` |
|---|---|
| `space.create` | Every column of `spaces`. `attachments` is a JSON string. |
| `space.update` | `id`, `fields`: `updated_at` and the columns that changed |
| `space.assign_folder` | `id`, `folder`, `updated_at` |
| `space.delete` | `id`. Takes the space's history and canvas agents with it. |
| `intent_event.log` | `id`, `space_id`, `event_type` (`completed`, `unarchived`, `recycled` or `recurrence_dismissed`), `due_at`, `due_at_utc`, `completed_at`, `recurrence_json`, `created_at` |
| `canvas_agent.created` | Every column of `canvas_agents` |
| `canvas_agent.updated` | `id`, `status`, `pid`, `pid_provided`, `updated_at` |
| `agent_session.created` | Every column of `agent_sessions` |
| `agent_session.updated` | `id`, `updated_at`, and either `status` and `summary`, or `session_id` |
| `agent_session.cca_result` | `id`, `cca_result_json`, `updated_at` |
| `agent_session.yolo` | `id`, `yolo_mode`, `updated_at` |
| `agent_session.deleted` | `id`. Takes the chat with it. |
| `agent_chat.appended` | `agent_id`, `seq`, `event_id`, `type`, `timestamp`, `payload` (a JSON string) |
| `subagent.created` | Every column of `subagent_records`, and a digest for each long text |
| `subagent.updated` | `id`, `updated_at` and the columns that changed |
| `subagent_tool.created` | Every column of `subagent_tool_calls`, and `result_digest` |
| `subagent_tool.updated` | `subagent_id`, `tool_call_id` and the columns that changed |

Only in `snapshot.jsonl`: `snapshot.begin` (`version`, `covered`, `garbage`,
`chunked`), the events above with one row each or `snapshot.chunk` (`path`,
`bytes`, `sha256`), and `snapshot.end` (`rows`, `sha256`).

Old logs also contain `intent.*` (now `space.*`), `intent_id` (now `space_id`),
`agent_chat.cleared`, a one-line `snapshot`, and `session_id` in spaces. They
are still read, but never written.

## Rules

**Writing.** Append the event first; it is on the disk when `appendEvent`
returns. Then make the same change in the cache. If that fails, the event still
counts, and the cache is built again on the next start. Text that belongs in a
file never goes only into an event or the cache.

**Not in the log**, because it is derived from files: canvas text for search and
the title taken from it (`updateCanvasContent`, `syncCanvasContent`), skills, and
the search and chat tables.

**Opening.** If the fingerprint shows that neither the log nor the cache has
changed since whim last closed, the cache is used as it is. Otherwise a new one
is built beside it in one transaction and takes its place. The cache never waits
for the disk, so a crash always means building it again.

**Replaying.** The snapshot first, then the segments by month and number, each
from top to bottom. `ts` doesn't change the order. Nothing in the log may keep
whim from starting:

- A line that can't be read or applied is skipped. The file is kept as
  `*.damaged-*`, the line is taken out, and the user is told once. A last line
  without an ending goes to `*.torn-*`.
- An operation or field this version doesn't know was written by a newer one. It
  stays in the log, what is known of it is applied, and the user is told.
- An update to something that was deleted does nothing.
- If part of a snapshot is missing, nothing is rewritten. A sync may still
  deliver it.

**Compacting.** Once a day, segments whose newest entry is over 30 days old are
folded into the snapshot (`compaction.ts`). Only the oldest ones in a row
qualify, because folding a later one first would change the result. The snapshot
names what it covers and is published before any segment is deleted, so stopping
at any point loses nothing and applies nothing twice. Compaction refuses
anything it doesn't fully understand. Long sub-agent texts that nothing recent
refers to expire here; chats and usage never do.

**Two computers.** Git joins segments that grew on both sides, and pulling
settles conflicts in snapshots (`workspace.ts`). The same event can therefore
turn up again in a segment that a snapshot already covers. In that case only
what is news is applied, and the newest version of a row wins.

## Changing it

- **A new column:** add it to the table and to `SNAPSHOT_COLUMNS` in
  `persistence-schema.ts`, or compaction drops it. Write and replay it, with a
  default for events that don't have it.
- **A new operation:** add it to `EVENT_FIELDS` and `applyEvent` in
  `eventlog.ts`. If its row has no `updated_at`, teach `isNews` when it is news.
- **Either of them, or anything else that changes what a replay produces:** raise
  `SCHEMA_VERSION` in `db-fingerprint.ts`, so existing caches are built again.
- Never change what an existing operation or field means. Old logs live forever,
  and another computer may still run an older version of whim. It keeps what it
  doesn't know, but shows nothing of it.
- Test it through a rebuild and through compaction. `database.test.ts`,
  `compaction.test.ts` and `compaction-recovery.test.ts` have examples of both.
