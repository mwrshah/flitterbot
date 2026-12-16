# Swimlane identity and order

## Architecture

A swimlane is a Pi session. `swimlanes.id` is the SDK session ID and JSONL header ID. Flitterbot generates no additional lane key. Messages, downstream sessions and message mappings refer to `swimlane_id`. A downstream session keeps its own `session_id` and tmux name. Hooks and managed tmux launches carry `FLITTERBOT_SWIMLANE_ID`.

`/` resolves the current default, `/$id` addresses a lane, and `/inbox` shows aggregate history. HTTP resources use `/api/streams`; client events and mutations use the SDK identity. Static web routes take precedence over lane IDs. A default is a real lane; the partial unique index allows at most one open default per owner.

## Pseudocode contracts and call graph

```text
create, fork or replace default
  → prepareNewPiSession(cwd, sessionsDir, fork?)
    → SDK create or createBranchedSession → getSessionId()
    → publish an exclusively owned JSONL; reopen with the same ID
  → bind tools and runtime; verify identity and session file
  → insert full row or atomically replace owner's default
  → publish managed session and notify clients
  → enqueue initial input if supplied

close, pin, reopen → reconcile file placement → preserve ID
move(id, beforeId | null) → require open lanes with the same owner and pin state
  → compute fractional key between neighbors → commit → notify clients

v26 offline cutover
  → lock and validate source, parents, ownership and references
  → discover headers, plan placement and fork ancestry repairs
  → rewrite confirmed links and typed references; rebuild tables
  → verify counts, foreign keys and SQLite integrity
  → rehearsal: roll back; apply: stage files → commit DB → finalize files
```

An empty lane needs no model turn. Pi defers its initial exclusive file creation until conversation content exists. Flitterbot writes the SDK header and reopens it before the first turn. A failed unpublished creation removes only the transcript it owns. A fork receives a new Pi ID; an existing lane never mints a replacement on recovery.

## Component tree

```text
SidebarSwimlanes [status query, move mutation]
├── Primary default [fixed]
├── Open lanes [drag within owner and pin group]
└── Recently closed and Pinned closed [newest closed first]
```

Only open lanes have manual order. Closing a lane clears its position and preserves its pin. Both closed sections sort by closing time with ID as the final tie-breaker. New and reopened lanes enter at the top of their open group. Fractional keys use SQLite binary collation. A normal move updates one row; a missing rank or a key longer than 64 characters triggers group compaction. Search displays a projection, not a new order.

## Deployment

The v26 runtime cannot use v27. Stop writers and managed children before switching. The application creates fresh v27 databases but refuses to upgrade a deployed v26 database at startup. Follow [the offline migration procedure](V26-CUTOVER-RUNBOOK.md) and [file recovery procedure](V27-FILES-RUNBOOK.md). Failed checks never authorize purging an unlinked conversation. Pre-v26 databases need the prior runtime's supported upgrade path first.

## Files

- `src/contracts/blackboard.ts`, `src/blackboard/schema.sql` — canonical schema and installer copy.
- `src/blackboard/migrate.ts`, `swimlane-preflight.ts`, `swimlane-files.ts`, `swimlane-links.ts` — offline conversion and diagnostics.
- `src/blackboard/swimlanes.ts` — one parent row, defaults, lifecycle and ordering.
- `src/runtime.ts`, `src/swimlanes/` — manager, SDK, queues, and transcript placement.
- `src/routes/`, `src/ws/`, `installer/hooks/`, `skills/tmux/` — resource, event and child routing.
- `web/src/routes/`, `web/src/components/sidebar.tsx`, `web/src/lib/swimlane-ordering.ts` — navigation and manual moves.
