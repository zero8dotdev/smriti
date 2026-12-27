/**
 * learn/lessons.ts - Short, proven lessons and when to give them
 *
 * A lesson says when it applies, what goes wrong and what to do instead. It
 * starts as a candidate and is only given to agents once it is proven: the
 * session it came from shows the failure and, later, the same kind of command
 * passing. Lessons that keep failing to help are retired.
 *
 * Imports nothing heavy on purpose: the hooks run on every tool call, so this
 * file must load in a few milliseconds (no QMD store, no models).
 */

import type { Database } from "bun:sqlite";
import { redact } from "../redact";

// =============================================================================
// Types
// =============================================================================

export type LessonStatus = "candidate" | "proven" | "retired";

/** What a lesson travels as: between machines, in .smriti/lessons/ and to the team server. */
export type LessonRecord = {
  id: string;
  /** null: applies in every project */
  project: string | null;
  title: string;
  /** When it applies, in the words of the task or error it should match */
  trigger: string;
  /** What to do, short enough to read in one glance */
  lesson: string;
  /** Normalized error line this lesson answers, if it came from a failure */
  errorSignature: string | null;
  /** Command shape it is about, e.g. "bun test" */
  command: string | null;
  files: string[];
  status: LessonStatus;
  /** Always worth knowing in this project (how to build, how to test) */
  always: boolean;
  evidence: LessonEvidence[];
  shown: number;
  helped: number;
  failed: number;
  author: string | null;
  source: "command" | "model" | "person" | "team";
  createdAt: string;
  updatedAt: string;
};

export type LessonEvidence = {
  sessionId: string;
  /** The command that failed, and the one that passed afterwards */
  failedCommand?: string;
  passedCommand?: string;
  error?: string;
  /** Words copied from the session that back the lesson */
  quote?: string;
};

export type LessonInput = Partial<LessonRecord> & Pick<LessonRecord, "title" | "trigger" | "lesson">;

/** Longer lessons get skimmed, cost tokens on every use, and hide the fix. */
export const MAX_LESSON_CHARS = 600;
const MAX_TITLE_CHARS = 120;

// =============================================================================
// Schema
// =============================================================================

export function initializeLessonTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS smriti_lessons (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT NOT NULL,
      trigger_text TEXT NOT NULL,
      lesson TEXT NOT NULL,
      error_signature TEXT,
      command TEXT,
      files TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'candidate',
      always INTEGER NOT NULL DEFAULT 0,
      evidence TEXT NOT NULL DEFAULT '[]',
      shown INTEGER NOT NULL DEFAULT 0,
      helped INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      author TEXT,
      source TEXT NOT NULL DEFAULT 'model',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_smriti_lessons_project ON smriti_lessons(project_id, status);
    CREATE VIRTUAL TABLE IF NOT EXISTS smriti_lessons_fts USING fts5(
      id UNINDEXED, title, trigger_text, lesson, files, tokenize='porter unicode61'
    );
    -- What was given to which session, and how it went
    CREATE TABLE IF NOT EXISTS smriti_lesson_uses (
      lesson_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      moment TEXT NOT NULL,
      outcome TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (lesson_id, session_id)
    );
    -- Sessions already read for lessons
    CREATE TABLE IF NOT EXISTS smriti_lesson_sessions (
      session_id TEXT PRIMARY KEY,
      last_message_id INTEGER NOT NULL DEFAULT 0,
      learned_at TEXT NOT NULL
    );
  `);
}

// =============================================================================
// Error signatures and command shapes
// =============================================================================

const ERROR_LINE =
  /\b(error|exception|fail(ed|ure)?|fatal|cannot|can't|could not|not found|no such|undefined|denied|refused|missing|unknown|unrecognized|invalid|unexpected|timed? ?out|panic|unable)\b/i;

/**
 * Reduce an error to the line that names it, with the parts that change from
 * run to run (paths, numbers, hashes) removed, so the same mistake looks the
 * same next time.
 */
export function errorSignature(output: string): string | null {
  const lines = output
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 3 && !/^(\w+: )?Exit code:? \d+$/i.test(l));
  // Prefer "SomeError: message": in a Python traceback that is the last line.
  const named = lines.filter((l) => /^(E\s+)?[\w.]*(Error|Exception)\b.*:/.test(l)).at(-1);
  const line = named ?? lines.find((l) => ERROR_LINE.test(l)) ?? lines[0];
  if (!line) return null;
  return (
    line
      .replace(/^(\w+: )?Exit code:? \d+\s*/i, "")
      .replace(/^E\s+/, "")
      .replace(/(?:[A-Za-z]:)?(?:[~.]{0,2}\/)[^\s'":,)]*\/([^\s'":,)/]+)/g, "$1")
      .replace(/\b0x[0-9a-f]+\b/gi, "N")
      .replace(/\b[0-9a-f]{7,40}\b/gi, (h) => (/\d/.test(h) ? "N" : h))
      .replace(/\b\d+(\.\d+)*(ms|s)?\b/g, "N")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200) || null
  );
}

const WRAPPERS = new Set(["sudo", "time", "env", "nohup", "exec", "command", "timeout"]);
const TWO_WORD = new Set([
  "git", "npm", "pnpm", "yarn", "bun", "cargo", "go", "docker", "kubectl", "pip", "uv", "poetry",
  "make", "deno", "dotnet", "gradle", "./gradlew", "mvn", "just", "rake", "bundle", "npx", "bunx",
]);
/** Failing here is part of looking around, not a mistake worth a lesson. */
const LOOKING = new Set([
  "ls", "cat", "grep", "rg", "find", "head", "tail", "sed", "awk", "test", "[", "which", "diff",
  "stat", "cd", "echo", "true", "false", "pwd", "wc", "sort", "tree", "file", "kill", "pkill", "sleep",
]);

/** Split a shell line into its simple commands, ignoring separators in quotes. */
function simpleCommands(line: string): string[] {
  const out: string[] = [];
  let cur = "", quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = "";
      cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (c === ";" || c === "\n" || c === "|" || (c === "&" && line[i + 1] === "&")) {
      if (line[i + 1] === c) i++;
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * The shape of a command: its program, plus the subcommand where that says
 * what it does. "cd app && FOO=1 python -m pytest -x tests/a.py" -> "pytest".
 */
export function commandShape(line: string): string | null {
  for (const part of simpleCommands(line)) {
    const words = part.split(/\s+/).filter((w) => !/^\w+=/.test(w));
    while (words.length && (WRAPPERS.has(words[0]!) || /^-|^\d+[smh]?$/.test(words[0]!))) words.shift();
    let [program, ...rest] = words;
    if (!program || LOOKING.has(program) || program === "source" || program === "." || program === "export") continue;
    if (/^(\S*\/)?python[\d.]*$/.test(program)) {
      const m = rest.indexOf("-m");
      if (m >= 0 && rest[m + 1]) return rest[m + 1]!;
      return "python";
    }
    if (program === "uv" && rest[0] === "run") return commandShape(rest.slice(1).join(" ")) ?? "uv run";
    if (program === "npx" || program === "bunx") return rest.find((w) => !w.startsWith("-")) ?? program;
    const base = program.replace(/^.*\/(?=[^/]+$)/, "");
    if (TWO_WORD.has(program) || TWO_WORD.has(base)) {
      const sub = rest.filter((w) => !w.startsWith("-"));
      if (["npm", "pnpm", "yarn", "bun"].includes(base) && sub[0] === "run" && sub[1]) return `${base} run ${sub[1]}`;
      return sub[0] ? `${base} ${sub[0]}` : base;
    }
    return base;
  }
  return null;
}

// =============================================================================
// Store
// =============================================================================

function toRecord(r: any): LessonRecord {
  return {
    id: r.id,
    project: r.project_id,
    title: r.title,
    trigger: r.trigger_text,
    lesson: r.lesson,
    errorSignature: r.error_signature,
    command: r.command,
    files: JSON.parse(r.files || "[]"),
    status: r.status,
    always: !!r.always,
    evidence: JSON.parse(r.evidence || "[]"),
    shown: r.shown,
    helped: r.helped,
    failed: r.failed,
    author: r.author,
    source: r.source,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// Punctuation counts: "rm -rf ./build" and "rm -rf / build" are not the same advice
const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Same project and same advice give the same id on every machine. */
export function lessonId(project: string | null, trigger: string, lesson: string): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(`${project ?? "*"}\n${squash(trigger)}\n${squash(lesson)}`);
  return "L" + h.digest("hex").slice(0, 10);
}

/**
 * Save a lesson. Secrets are removed from every field first. Saving the same
 * lesson again adds its evidence instead of a second copy.
 */
export function saveLesson(db: Database, input: LessonInput): LessonRecord {
  const clean = (s: string | null | undefined, max: number) => (s ? redact(s).text.trim().slice(0, max) : "");
  const title = clean(input.title, MAX_TITLE_CHARS).replace(/\s+/g, " ");
  const trigger = clean(input.trigger, 400).replace(/\s+/g, " ");
  const lesson = clean(input.lesson, 5000);
  if (!title || !trigger || !lesson) throw new Error("A lesson needs a title, a trigger and the lesson itself.");
  if (lesson.length > MAX_LESSON_CHARS)
    throw new Error(`Lesson is ${lesson.length} characters; keep it under ${MAX_LESSON_CHARS}.`);

  const project = input.project ?? null;
  const id = input.id ?? lessonId(project, trigger, lesson);
  const evidence = (input.evidence ?? []).map((e) => ({
    sessionId: e.sessionId,
    ...(e.failedCommand ? { failedCommand: clean(e.failedCommand, 300) } : {}),
    ...(e.passedCommand ? { passedCommand: clean(e.passedCommand, 300) } : {}),
    ...(e.error ? { error: clean(e.error, 300) } : {}),
    ...(e.quote ? { quote: clean(e.quote, 300) } : {}),
  }));
  const now = new Date().toISOString();
  const old = getLesson(db, id);
  const merged = [...(old?.evidence ?? [])];
  for (const e of evidence) {
    if (!merged.some((m) => m.sessionId === e.sessionId && m.failedCommand === e.failedCommand)) merged.push(e);
  }
  const rank = { candidate: 0, proven: 1, retired: 2 } as const;
  const wanted = input.status ?? "candidate";
  const status = old && rank[old.status] > rank[wanted] ? old.status : wanted;
  const files = JSON.stringify((input.files ?? old?.files ?? []).slice(0, 10).map((f) => clean(f, 200)));

  db.transaction(() => {
    db.prepare(
      `INSERT INTO smriti_lessons (id, project_id, title, trigger_text, lesson, error_signature, command, files,
         status, always, evidence, author, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, trigger_text = excluded.trigger_text,
         lesson = excluded.lesson, files = excluded.files, status = excluded.status, always = excluded.always,
         evidence = excluded.evidence, updated_at = excluded.updated_at`
    ).run(
      id, project, title, trigger, lesson,
      clean(input.errorSignature, 200) || null, clean(input.command, 80) || null, files,
      status, (input.always ?? old?.always) ? 1 : 0, JSON.stringify(merged.slice(-10)),
      input.author ?? null, input.source ?? "model", input.createdAt ?? now, now
    );
    db.prepare(`DELETE FROM smriti_lessons_fts WHERE id = ?`).run(id);
    db.prepare(`INSERT INTO smriti_lessons_fts (id, title, trigger_text, lesson, files) VALUES (?, ?, ?, ?, ?)`)
      .run(id, title, trigger, lesson, files);
  })();
  return getLesson(db, id)!;
}

export function getLesson(db: Database, id: string): LessonRecord | null {
  const r = db.prepare(`SELECT * FROM smriti_lessons WHERE id = ?`).get(id);
  return r ? toRecord(r) : null;
}

export function listLessons(
  db: Database,
  f: { project?: string | null; status?: LessonStatus; limit?: number } = {}
): LessonRecord[] {
  const where: string[] = [], params: any[] = [];
  if (f.project) { where.push(`(project_id = ? OR project_id IS NULL)`); params.push(f.project); }
  if (f.status) { where.push(`status = ?`); params.push(f.status); }
  return db
    .prepare(`SELECT * FROM smriti_lessons ${where.length ? "WHERE " + where.join(" AND ") : ""}
              ORDER BY status = 'proven' DESC, helped - failed DESC, updated_at DESC LIMIT ?`)
    .all(...params, f.limit ?? 200)
    .map(toRecord);
}

export function setLessonStatus(db: Database, id: string, status: LessonStatus): boolean {
  return db.prepare(`UPDATE smriti_lessons SET status = ?, updated_at = ? WHERE id = ?`)
    .run(status, new Date().toISOString(), id).changes > 0;
}

export function deleteLesson(db: Database, id: string): boolean {
  db.prepare(`DELETE FROM smriti_lessons_fts WHERE id = ?`).run(id);
  db.prepare(`DELETE FROM smriti_lesson_uses WHERE lesson_id = ?`).run(id);
  return db.prepare(`DELETE FROM smriti_lessons WHERE id = ?`).run(id).changes > 0;
}

// =============================================================================
// Giving a lesson at the right moment
// =============================================================================

export type Moment =
  /** A session starts: what is always worth knowing here, and commands that do not run as is */
  | { kind: "start" }
  /** The agent was given a task */
  | { kind: "task"; text: string }
  /** The agent opened, searched or changed files: the path or the command */
  | { kind: "file"; text: string }
  /** A command or tool just failed */
  | { kind: "failure"; command?: string; error: string };

const COMMON = new Set(
  ("the and for with that this from have not are was but you your can will use when into error failed fail file " +
    "line test tests run code add fix make get set new all any out its has does should must need using function " +
    "class type value return please want change update issue problem work working").split(" ")
);
/** Crude on purpose: "invoices" and "invoice", "caching" and "cache" must meet. */
const stem = (w: string) => (w.length < 5 ? w : w.replace(/ies$/, "y").replace(/(ing|ed|es|s)$/, "").replace(/e$/, ""));
export function keywords(text: string): Set<string> {
  return new Set(
    // Split camelCase and snake_case too: a task says "rate limit", code says rateLimit
    (text.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
      .filter((w) => !COMMON.has(w) && !/^\d+$/.test(w))
      .map(stem)
  );
}

/** Share of the words of `a` also in `b`. */
function overlap(a: Set<string>, b: Set<string>): { shared: number; share: number } {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return { shared, share: a.size ? shared / a.size : 0 };
}

/** How much of a lesson's wording a task must share. */
const TASK_SHARE = 0.25;

/**
 * Pick the proven lessons worth giving at this moment, best first. Returning
 * nothing is the normal answer: an irrelevant lesson costs tokens and can
 * mislead, so each moment has its own bar to clear.
 */
export function pickLessons(
  db: Database,
  moment: Moment,
  opts: { project?: string | null; sessionId?: string; limit?: number } = {}
): LessonRecord[] {
  const limit = opts.limit ?? (moment.kind === "start" ? 5 : moment.kind === "task" ? 3 : 1);
  const rows = db.prepare(
    `SELECT l.* FROM smriti_lessons l
     WHERE l.status = 'proven' AND (l.project_id IS NULL OR l.project_id = ?)
       AND NOT EXISTS (SELECT 1 FROM smriti_lesson_uses u WHERE u.lesson_id = l.id AND u.session_id = ?)`
  ).all(opts.project ?? null, opts.sessionId ?? "").map(toRecord);
  if (rows.length === 0) return [];

  const scored: { l: LessonRecord; score: number }[] = [];
  if (moment.kind === "start") {
    for (const l of rows) if (l.always || l.source === "command") scored.push({ l, score: 1 + l.evidence.length + l.helped - l.failed });
  } else if (moment.kind === "failure") {
    const sig = errorSignature(moment.error);
    const words = keywords(sig ?? "");
    const shape = moment.command ? commandShape(moment.command) : null;
    for (const l of rows) {
      if (!sig) continue;
      if (!l.errorSignature) {
        // A lesson written by a person or a model may quote the error in its trigger
        const o = overlap(words, keywords(l.trigger));
        if (o.shared >= 3 && o.share >= 0.8) scored.push({ l, score: o.share });
        continue;
      }
      const same = l.errorSignature === sig;
      const o = overlap(keywords(l.errorSignature), words);
      if (same || (o.shared >= 3 && o.share >= 0.6)) scored.push({ l, score: (same ? 2 : o.share) + (l.command === shape ? 0.5 : 0) });
    }
  } else if (moment.kind === "file") {
    for (const l of rows) {
      // The most exact path wins; a lesson about many files is less about this one
      // and one about a top folder is about everything, so it is left to the task
      const hit = Math.max(0, ...l.files.filter((f) => /.\/./.test(f) && moment.text.includes(f)).map((f) => f.split("/").length));
      if (hit) scored.push({ l, score: hit + 1 / l.files.length });
    }
  } else {
    // Rare words count for more, so "the parser" does not match every lesson
    const task = keywords(moment.text);
    const df = new Map<string, number>();
    const words = new Map(rows.map((l) => [l.id, keywords(`${l.title} ${l.trigger} ${l.files.join(" ")}`)]));
    for (const set of words.values()) for (const w of set) df.set(w, (df.get(w) ?? 0) + 1);
    for (const l of rows) {
      let score = 0, shared = 0, all = 0;
      for (const w of words.get(l.id)!) {
        const weight = Math.log(1 + rows.length / df.get(w)!);
        all += weight;
        if (!task.has(w)) continue;
        shared++;
        score += weight;
      }
      if ((shared >= 2 && score / all >= TASK_SHARE) || l.files.some((f) => moment.text.includes(f))) scored.push({ l, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || b.l.helped - a.l.helped);
  return scored.slice(0, limit).map((s) => s.l);
}

/** Two command lines that do the same thing apart from spacing and `cd` prefixes. */
export function sameCommand(a: string, b: string): boolean {
  const norm = (s: string) => simpleCommands(s).filter((c) => !/^cd\s/.test(c)).join(" && ").replace(/\s+/g, " ").replace(/\s*2>&1.*$/, "");
  return norm(a) === norm(b);
}

export function recordShown(db: Database, lessons: LessonRecord[], sessionId: string, moment: Moment["kind"]): void {
  const now = new Date().toISOString();
  for (const l of lessons) {
    const added = db.prepare(
      `INSERT OR IGNORE INTO smriti_lesson_uses (lesson_id, session_id, moment, created_at) VALUES (?, ?, ?, ?)`
    ).run(l.id, sessionId, moment, now).changes;
    if (added) db.prepare(`UPDATE smriti_lessons SET shown = shown + 1 WHERE id = ?`).run(l.id);
  }
}

/** After this many more misses than hits a lesson is no longer given. */
const RETIRE_AFTER = 3;

export function recordOutcome(db: Database, lessonId: string, sessionId: string, outcome: "helped" | "failed"): void {
  const changed = db.prepare(
    `UPDATE smriti_lesson_uses SET outcome = ? WHERE lesson_id = ? AND session_id = ? AND outcome IS NULL`
  ).run(outcome, lessonId, sessionId).changes;
  if (!changed) return;
  db.prepare(`UPDATE smriti_lessons SET ${outcome} = ${outcome} + 1 WHERE id = ?`).run(lessonId);
  db.prepare(`UPDATE smriti_lessons SET status = 'retired' WHERE id = ? AND failed - helped >= ?`).run(lessonId, RETIRE_AFTER);
}

/** The text an agent reads. */
export function formatLessons(lessons: LessonRecord[], kind: Moment["kind"]): string {
  if (lessons.length === 0) return "";
  const head = {
    start: "Learned in earlier sessions on this project:",
    task: "Lessons from earlier sessions that match this task. Check each against the code before relying on it:",
    file: "Learned in earlier sessions about this part of the project. Check it against the code before relying on it:",
    failure: "This failure was solved here before:",
  }[kind];
  return `${head}\n${lessons.map((l) => `- ${l.title}: ${l.lesson.replace(/\n+/g, " ")} [${l.id}]`).join("\n")}`;
}
