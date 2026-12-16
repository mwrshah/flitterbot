# v26 to v27 swimlane cutover preflight

Run this procedure for each active blackboard. Record its resolved path and file identity so the same database is counted once, and inventory the Pi runtimes and downstream tmux sessions against that database. Rehearse using a consistent SQLite backup in a scratch directory. Use SQLite's backup API or the CLI's `.backup` command to capture committed WAL state. A standalone copy of a source DB file can omit committed data in its WAL.

## Run the reporter

From the worktree root, use an explicit path to the v26 copy.

```sh
node src/blackboard/swimlane-preflight.ts /absolute/scratch/blackboard-v26.db
```

The reporter opens the given SQLite file read-only and prints a JSON report. Exit status `0` means the database identity checks passed. Status `1` means the report contains blocking findings. Status `2` means the invocation, database, or source schema could not be checked. The v26 schema must have the durable JSON document tables. The earlier v25 cutover prototype is incompatible with this source.

`assertSwimlaneCutoverReady(db)` is the migration tripwire. Run it against v26 before renaming or rebuilding the legacy tables, within the transaction that locks out writers for cutover. It throws with a finding count, examples, and this runbook. Use the reporter for the full list. Both use only SQLite reads. A passing report covers typed database IDs and the recorded default candidates. Confirm the runtime inventory, transcript ownership and persisted links separately.

## Run the offline cutover

For v26 only. Use the previous release to upgrade older supported databases to v26 first. Do not use the old experimental v26 schema. Stop Flitterbot, background writers and managed tmux children before the final backup. Keep the v26 binaries, SQLite backup, settings, and both transcript directories together as a restore point. Verify that all three paths in the rehearsal below refer to the correct instance and that the scratch files do not share inodes with live files.

```sh
node src/blackboard/migrate.ts \
  --database /absolute/scratch/blackboard.db \
  --control-surface /absolute/scratch/control-surface \
  --recorded-root /absolute/original/control-surface \
  --origin http://localhost:3000
```

Use the actual browser origin, repeating `--origin` for other trusted origins. `--recorded-root` accepts an old path prefix for discovery only; it defaults to `--control-surface`. The default command rehearses SQL and rolls it back without staging files. Review the output, then repeat with `--apply` on the disposable copy and verify it. See [file staging and recovery](V27-FILES-RUNBOOK.md). An existing staging directory requires recovery, not a retry.

For production, repeat preflight and rehearsal against the stopped instance, using its own database and control-surface paths. Omit `--recorded-root` when those paths match. Use `--apply` only after review. Confirm schema 27, `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, expected row counts and transcript ownership. Deploy the matching server, browser, hooks and tmux skill together. Do not attach old child processes. Before restarting, review the configured closed-lane wipe policy. Roll back by stopping all writers and restoring the full matched v26 backup and binaries, never only the SQLite file.

## Resolve findings

| Finding | Operator action |
| --- | --- |
| `ambiguous-default` | Preserve every listed Pi ID. Establish the current Pi ID for that owner using the configured default routing, the pre-shutdown runtime inventory and the managed session headers. Reconcile the exact owner and lifecycle records in v26, then rerun preflight. |
| `retired-default-pi-session`, `unbound-pi-session`, `reference-to-unbound-pi-session` | Review the exact Pi ID and its dependents using the inventory below. Review a retired-default or legacy unlinked orchestrator for cleanup only after confirming retirement, ownership, and liveness. Resolve other roles and uncertain ownership individually. |
| `missing-pi-parent`, `multiple-pi-parents`, `unresolved-stream-parent` | Use the reported legacy stream ID to find its Pi records and managed transcript header. Recover the original parent from verified records, or reconcile competing records one at a time. Preserve every stream-linked Pi ID during cleanup review. |
| `unresolved-stream-id`, `unresolved-pi-session-id`, `unresolved-message-id` | Look up the reported row and exact dangling value in the named table, the transcript and the backup. Recover the referenced row or approve a specific repair or disposition for the dependent row. |
| `contradictory-ids`, `owner-mismatch`, `invalid-id` | Reconcile the named row using the transcript header, original ownership records and, for mappings, the message and the agent transcript entry. Keep all implicated records protected until their identity and disposition are established. |

For each owner, preserve the current default in `protectedDefaults`, including the separate group with SQL `NULL` ownership. One open linked `defaultStream` or one nonterminal unlinked default can establish the recorded candidate. An offline snapshot can also show the most recently started unlinked default as ended with reason `shutdown`. Tied or unusable timestamps, inconsistent lifecycle fields, or a competing linked default can leave several plausible IDs. Reconcile each recorded group with the runtime inventory before approving cleanup. Preserve all stream-linked Pi sessions, including closed lanes.

For messages and downstream sessions, a legacy `stream_id` can resolve through its unique Pi parent, and a `pi_session_id` can resolve directly. When both are populated they must agree. Two SQL `NULL` values are allowed for an unscoped row. A mapping's `server_id` must resolve to the message, and any Pi scope carried by both records must agree. Keep downstream `sessions.session_id` and tmux identities intact for surviving rows.

## Inventory each proposed cleanup ID

1. Bind `:pi_id` to one exact Pi ID on the copy. Collect its parent row, direct dependents and inherited message mappings. Keep the keys and ownership fields in the manifest.

   ```sql
   SELECT pi_session_id, role, session_user, stream_id, status, started_at, ended_at,
          end_reason, runtime_instance_id, pid, session_file
   FROM pi_sessions WHERE pi_session_id = :pi_id;

   SELECT id, stream_id, pi_session_id
   FROM messages WHERE pi_session_id = :pi_id;

   SELECT m.server_id, m.agent_id, m.pi_session_id, msg.stream_id,
          msg.pi_session_id AS message_pi_session_id
   FROM message_id_map m LEFT JOIN messages msg ON msg.id = m.server_id
   WHERE m.pi_session_id = :pi_id OR msg.pi_session_id = :pi_id;

   SELECT session_id, stream_id, pi_session_id, status, ended_at, tmux_session, transcript_path
   FROM sessions WHERE pi_session_id = :pi_id;

   SELECT p.action_id, p.related_session_id, p.status
   FROM pending_actions p JOIN sessions s ON s.session_id = p.related_session_id
   WHERE s.pi_session_id = :pi_id;
   ```

2. Check each dependent against surviving lanes, mappings, pending actions and other retained records. Treat a populated `stream_id` on a row pointing to an unbound Pi ID, or a mapping with a conflicting owner, as a conflict. Confirm the candidate has no live Pi runtime and check every dependent against actual tmux and process state. Persisted status, PID, and tmux name are inventory hints. Keep live or uncertain dependents and defer their parent cleanup. Keep tmux sessions running.
3. Record the exact managed Pi transcript paths under the configured session and archive roots. Resolve links and aliases, compare file identities, verify that the Pi JSONL session header ID matches the approved ID, and verify exclusive ownership. Include references from retained transcripts, such as parent session lineage, in the ownership review. Record an absent or unmaterialized transcript separately. Preserve unmanaged, shared or unverified paths and downstream transcripts. Enumerate derived search entries and references from persisted Flitterbot links, including typed fields, JSON metadata and parsed text. Route links to missing or conflicting IDs to review.
4. Record the database identity, backup, per-owner protected IDs, exact table keys, expected owner and state for each row, file identities, dependent counts, links and search entries in the proposed manifest. Review every item. Cleanup candidates are limited to verified retired unlinked defaults and legacy unlinked orchestrators, plus exclusively owned messages and mappings and ended downstream rows with no surviving lane or live work.

## Apply separately from migration

Rehearse repair and cleanup on copies, then rerun the reporter and rehearse the schema cutover. Before a live apply, obtain approval for the exact manifest, quiesce all database and transcript writers, and verify that the DB and managed transcript restore point is usable. Recheck the manifest against the expected quiesced state. Return any item with unexpected changes in row keys, ownership, runtime state, dependent counts, file identities or protected defaults to review.

Stage approved files in reversible quarantine using the manifest. In a separate v26 transaction, apply the approved row repairs and any approved removals by explicit primary key, guarded by the recorded owner, status and relationships. Verify the expected row counts. Resolve dependencies before parents so foreign-key actions cannot silently clear ownership on retained records. Check `PRAGMA foreign_key_check`, and roll back both the database edits and file staging if validation fails. Resume after an interruption by reconciling the recorded staging and transaction state, then run preflight again.

Confirm that approved IDs and paths are absent from active storage and derived search, surviving and protected IDs still match, and the durable JSON settings and projections are intact. Recheck persisted links and preflight on the cleaned v26 database. Keep staged files and the restore point through the agreed recovery window. Retention of older backups and snapshots is a separate decision. Start the v27 migration only after the cleaned v26 state passes review.
