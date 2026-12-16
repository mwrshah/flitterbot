# Offline v27 transcript repair

Use a disposable, consistent v26 SQLite copy and matching copies of the two transcript directories. Follow [v26 preflight](V26-CUTOVER-RUNBOOK.md) first, including review of protected defaults and unlinked rows. Keep writers and startup reconciliation off throughout. Use a private scratch directory on one filesystem supporting hard links. Copy file contents independently of the live files. Never hard-link to live storage.

Use `--recorded-root` to specify the original absolute control-surface path in the database and headers. Use `--control-surface` for the independent scratch tree. Never promote scratch paths to production.

## Review the plan

From the repository root, substitute the scratch paths below. The database handle can be read-only.

```sh
node --input-type=module <<'JS'
import { DatabaseSync } from "node:sqlite";
import { planSwimlaneFiles } from "./src/blackboard/swimlane-files.ts";
const db = new DatabaseSync("/absolute/scratch/v26.db", { readOnly: true });
const plan = planSwimlaneFiles(db, "/absolute/scratch/control-surface", "/absolute/original/control-surface");
console.log(JSON.stringify({ ...plan, paths: Object.fromEntries(plan.paths) }, null, 2));
db.close();
JS
```

Save the report outside the managed roots along with the database identity. Check every final path, including DB-only corrections. The planner scans direct `.jsonl` children of `sessions/` and `archived-sessions/`. Header IDs establish ownership. Closed unpinned streams use the archive. Open streams, pinned streams and the protected unlinked default stay active. A unique header can recover a null or stale managed path.

* Resolve malformed headers, symlinks, shared files, duplicate IDs, conflicting basename claims, unmanaged DB paths and missing transcripts individually before retrying. A missing file blocks even a null recorded path. Check the snapshot, ownership and materialization history. The planner never generates empty histories or searches backups.
* Both directory slots and the recorded managed basename can identify a parent. Review every header rewrite. A missing managed parent, self-reference or ambiguous path blocks the plan. External paths stay unchanged. Inspect `danglingExternalLineage` separately for unavailable external parents. Never substitute a local file by matching an external basename.
* Keep `unowned` files in place. Review their lineage separately since the planner edits only owned headers. Leave unrelated entries and backup directories alone.

## Coordinate with SQLite

1. Revalidate preflight and the plan against the same offline v26 state before rebuilding tables. Call `stage()` once. It rechecks the inventory and publishes changes with exclusive links. Review the resulting files before committing. For a rollback rehearsal call `rollback()` and compare the original paths and hashes, then make a fresh plan.
2. In the migration transaction use `paths.get(pi_session_id)` for every final `session_file`. Check cardinality, header IDs, locations, lineage, foreign keys and schema version. On confirmed transaction failure roll back SQLite and call `rollback()`. Staging attempts its own undo on failure. If commit is uncertain, stop and inspect persisted state first.
3. After confirmed v27 commit check all final paths and hashes, then call `finalize()` once to remove the staging links. Never roll back files after commit. Recheck both trees, unowned files, search results and SQLite integrity before considering a restart.

## Recover after interruption

Keep writers stopped. Preserve the interrupted state and inspect SQLite with its WAL. Check `SELECT MAX(version) FROM schema_migrations` and verify the corresponding tables and rows. An existing `.swimlane-v27/` blocks replanning. Inspect its `manifest.json` against the saved report. For each entry check the session ID, SHA-256 (`before` and `after`), device and inode. The numbered `.old` link holds the original. A header edit uses a separate `.new` file. A pure move links the target to `.old`. The source and target may be the same pathname.

* **v26 persisted.** Walk entries in reverse. Leave an intact original source alone. For an installed target verify that it still links to the expected staging file and matches the after hash before unlinking that target name. If the original source is absent, exclusively link the verified `.old` back to the source. Confirm every source matches its before hash. Entries never started may have no staging links.
* **v27 persisted.** Verify every DB path and target against the plan and after hash. If a target is absent, exclusively link the verified staged result into its empty slot. Leave correct targets in place. Finalization may already have removed some staging links.
* **Conflicting or incomplete evidence.** Stop on an unexpected occupant, hash, identity, version or incomplete manifest. Preserve all variants for manual reconciliation. Never overwrite, infer commit from file placement, or restore from backups automatically.

After verification remove only accounted-for staging links, then the manifest and empty journal directory. Repeat preflight and planning for v26 or the post-commit checks for v27. SQLite and filesystem changes commit independently. The journal supports manual process-crash recovery and cannot guarantee filesystem durability after power loss.
