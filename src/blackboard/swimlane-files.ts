import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

const roots = ["sessions", "archived-sessions"] as const;
const runbook = "features/swimlanes/V27-FILES-RUNBOOK.md";

type Row = {
  id: string;
  session_file: string | null;
  status: string | null;
  pinned: number | null;
};
type Header = { type: "session"; id: string; parentSession?: string };
type Change = {
  id: string;
  source: string;
  target: string;
  before: string;
  after: string;
  original: string;
  prepared: string;
};

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function stat(file: string) {
  return fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
}

function read(file: string) {
  const info = stat(file);
  if (!info?.isFile() || info.nlink !== 1n)
    throw new Error(`Expected an exclusively owned regular transcript: ${file}`);
  const bytes = fs.readFileSync(file);
  const newline = bytes.indexOf(10);
  let end = newline < 0 ? bytes.length : newline;
  if (bytes[end - 1] === 13) end--;
  let header: Header;
  try {
    header = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes.subarray(0, end)));
    if (
      header?.type !== "session" ||
      typeof header.id !== "string" ||
      !header.id.trim() ||
      (header.parentSession !== undefined &&
        (typeof header.parentSession !== "string" || !header.parentSession.trim()))
    )
      throw new Error("Invalid session identity or parentSession");
  } catch (cause) {
    throw new Error(`Invalid Pi session header: ${file}`, { cause });
  }
  return { header, bytes, end, hash: digest(bytes), identity: `${info.dev}/${info.ino}` };
}

function repair(file: ReturnType<typeof read>, parentSession: string) {
  return Buffer.concat([
    Buffer.from(JSON.stringify({ ...file.header, parentSession })),
    file.bytes.subarray(file.end),
  ]);
}

function inventory(root: string) {
  const files = new Map<
    string,
    { source: string; header: Header; hash: string; identity: string }
  >();
  for (const name of roots) {
    const dir = path.join(root, name);
    const info = stat(dir);
    if (!info) continue;
    if (!info.isDirectory()) throw new Error(`Invalid managed directory: ${dir}`);
    for (const entry of fs.readdirSync(dir).sort()) {
      if (!entry.endsWith(".jsonl")) continue;
      const source = path.join(dir, entry);
      const { header, hash, identity } = read(source);
      const other = files.get(header.id);
      if (other) throw new Error(`Duplicate Pi ID ${header.id}: ${other.source}, ${source}`);
      files.set(header.id, { source, header, hash, identity });
    }
  }
  return files;
}

function verify(file: string, hash: string) {
  if (!stat(file)?.isFile() || digest(fs.readFileSync(file)) !== hash)
    throw new Error(`Transcript changed: ${file}. See ${runbook}`);
}

function verifyLink(file: string, reference: string, hash: string) {
  const a = stat(file);
  const b = stat(reference);
  if (!a || !b || a.dev !== b.dev || a.ino !== b.ino)
    throw new Error(`Unexpected file identity: ${file}. See ${runbook}`);
  verify(file, hash);
}

function removeLink(file: string, reference: string, hash: string) {
  verifyLink(file, reference, hash);
  fs.unlinkSync(file);
}

export function planSwimlaneFiles(
  db: DatabaseSync,
  controlSurfaceDir: string,
  recordedDir = controlSurfaceDir,
) {
  const root = path.resolve(controlSurfaceDir);
  const managedDirectories = new Set(
    [root, path.resolve(recordedDir)].flatMap((base) => roots.map((name) => path.join(base, name))),
  );
  if (!stat(root)?.isDirectory()) throw new Error(`Invalid control surface directory: ${root}`);
  const journal = path.join(root, ".swimlane-v27");
  if (stat(journal)) throw new Error(`Unresolved staging directory ${journal}. See ${runbook}`);
  if (db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()?.v !== 26)
    throw new Error("Expected v26 for transcript planning");
  const rows = db
    .prepare(`
    SELECT p.pi_session_id AS id, p.session_file,
           CASE WHEN p.stream_id IS NULL AND p.role = 'default' THEN 'open' ELSE s.status END AS status,
           CASE WHEN p.stream_id IS NULL THEN 0 ELSE s.pinned END AS pinned
    FROM pi_sessions p LEFT JOIN streams s ON s.id = p.stream_id ORDER BY p.pi_session_id
  `)
    .all() as Row[];
  const files = inventory(root);
  const paths = new Map<string, string>();
  const aliases = new Map<string, string>();
  const missing: Row[] = [];
  const danglingExternalLineage: { id: string; parentSession: string }[] = [];
  const changes: Change[] = [];
  const parents = new Map<string, string>();

  function claim(file: string, id: string) {
    const name = path.basename(file);
    const previous = aliases.get(name);
    if (previous && previous !== id)
      throw new Error(`Ambiguous transcript path ${file} for ${previous} and ${id}`);
    aliases.set(name, id);
  }
  for (const [id, file] of files) claim(file.source, id);
  for (const row of rows) {
    const { id, session_file: recorded } = row;
    if (
      !id?.trim() ||
      !["open", "closed"].includes(row.status ?? "") ||
      (row.pinned !== 0 && row.pinned !== 1)
    )
      throw new Error(`Unresolved stream placement for Pi session ${id}`);
    if (recorded !== null) {
      if (
        !path.isAbsolute(recorded) ||
        path.resolve(recorded) !== recorded ||
        !managedDirectories.has(path.dirname(recorded)) ||
        !recorded.endsWith(".jsonl")
      )
        throw new Error(`Unmanaged session_file for ${id}: ${recorded}`);
      claim(recorded, id);
    }
    const file = files.get(id);
    if (!file) {
      missing.push(row);
      continue;
    }
    const dir = row.status === "closed" && !row.pinned ? roots[1] : roots[0];
    paths.set(id, path.join(root, dir, path.basename(file.source)));
  }
  if (missing.length)
    throw new Error(`Missing managed Pi transcripts: ${JSON.stringify(missing)}. See ${runbook}`);

  for (const [id, target] of paths) {
    const { source, header, hash } = files.get(id)!;
    const parent = header.parentSession;
    let after = hash;
    if (parent) {
      if (!path.isAbsolute(parent) || path.resolve(parent) !== parent)
        throw new Error(`Ambiguous parentSession for ${id}: ${parent}`);
      if (managedDirectories.has(path.dirname(parent))) {
        const owner = aliases.get(path.basename(parent));
        const final = owner && (paths.get(owner) ?? files.get(owner)?.source);
        if (!final || owner === id)
          throw new Error(`Unresolved managed parentSession for ${id}: ${parent}`);
        if (parent !== final) {
          parents.set(id, final);
          after = digest(repair(read(source), final));
        }
      } else if (!stat(parent)?.isFile()) {
        danglingExternalLineage.push({ id, parentSession: parent });
      }
    }
    if (source === target && after === hash) continue;
    const slot = path.join(journal, String(changes.length));
    changes.push({
      id,
      source,
      target,
      before: hash,
      after,
      original: `${slot}.old`,
      prepared: `${slot}.new`,
    });
  }
  const unowned = [...files.values()].filter((f) => !paths.has(f.header.id)).map((f) => f.source);

  let state: "planned" | "staging" | "staged" | "finished" = "planned";
  const undo: (() => void)[] = [];
  const manifest = path.join(journal, "manifest.json");

  function rollback() {
    if (state === "finished" || state === "planned") return;
    while (undo.length) {
      undo.at(-1)!();
      undo.pop();
    }
    state = "finished";
  }

  function stage() {
    if (state !== "planned") throw new Error("Transcript plan already used");
    if (JSON.stringify([...inventory(root)]) !== JSON.stringify([...files]))
      throw new Error("Transcript inventory changed after planning");
    if (!changes.length) {
      state = "staged";
      return;
    }
    fs.mkdirSync(journal, { mode: 0o700 });
    state = "staging";
    undo.push(() => fs.rmdirSync(journal));
    try {
      fs.writeFileSync(manifest, JSON.stringify(changes, null, 2), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      undo.push(() => fs.unlinkSync(manifest));
      for (const { id, source, target, original, prepared, before, after } of changes) {
        const dir = path.dirname(target);
        if (!stat(dir)) {
          fs.mkdirSync(dir, { mode: 0o700 });
          undo.push(() => fs.rmdirSync(dir));
        }
        const parent = parents.get(id);
        if (parent) {
          fs.writeFileSync(prepared, repair(read(source), parent), {
            flag: "wx",
            mode: 0o600,
            flush: true,
          });
          undo.push(() => {
            verify(prepared, after);
            fs.unlinkSync(prepared);
          });
        }
        fs.linkSync(source, original);
        undo.push(() => removeLink(original, source, before));
        removeLink(source, original, before);
        undo.push(() => {
          verify(original, before);
          fs.linkSync(original, source);
        });
        const replacement = parent ? prepared : original;
        fs.linkSync(replacement, target);
        undo.push(() => removeLink(target, replacement, after));
        verify(target, after);
      }
      state = "staged";
    } catch (error) {
      try {
        rollback();
      } catch (failure) {
        throw new AggregateError(
          [error, failure],
          `Transcript rollback incomplete. See ${runbook}`,
        );
      }
      throw error;
    }
  }

  function finalize() {
    if (state !== "staged") throw new Error("Expected staged transcripts");
    state = "finished";
    undo.length = 0;
    if (!changes.length) return;
    for (const change of changes) {
      verifyLink(
        change.target,
        parents.has(change.id) ? change.prepared : change.original,
        change.after,
      );
      verify(change.original, change.before);
    }
    for (const { id, target, original, prepared, after } of changes) {
      if (parents.has(id)) removeLink(prepared, target, after);
      fs.unlinkSync(original);
    }
    fs.unlinkSync(manifest);
    fs.rmdirSync(journal);
  }

  return {
    paths,
    unowned,
    danglingExternalLineage,
    changes: changes.map((change) => ({ ...change })),
    stage,
    rollback,
    finalize,
  };
}
