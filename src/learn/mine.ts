/**
 * learn/mine.ts - Read a finished session and find what is worth learning
 *
 * Two sources:
 *  - Command lessons, found without a model: a command that could not run here,
 *    followed by the form that did. The session itself is the proof.
 *  - Written lessons: a prompt for a model, whose answer is only accepted when
 *    it quotes the session word for word.
 */

import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { redact } from "../redact";
import {
  commandShape, errorSignature, sameCommand, saveLesson, recordOutcome, listLessons, keywords,
  MAX_LESSON_CHARS, type LessonInput, type LessonRecord,
} from "./lessons";

export type Step = {
  kind: "command" | "edit" | "tool" | "say" | "ask";
  /** The command line, the file edited, the tool name, or the text said */
  text: string;
  ok: boolean;
  output: string;
};

export type Session = { id: string; cwd: string | null; steps: Step[] };

const MAX_OUTPUT = 4000;
const clip = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n * 0.4) + "\n[...]\n" + s.slice(-n * 0.6));

// =============================================================================
// Reading sessions
// =============================================================================

/** Read a Claude Code transcript (main session or subagent). */
export function readClaudeTranscript(path: string): Session {
  return parseClaudeTranscript(readFileSync(path, "utf8"));
}

export function parseClaudeTranscript(jsonl: string): Session {
  const steps: Step[] = [];
  const open = new Map<string, Step>();
  let id = "", cwd: string | null = null;
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; } // last line may be half written
    id ||= e.agentId ?? e.sessionId ?? "";
    cwd ??= e.cwd ?? null;
    if (e.isMeta || (e.type !== "user" && e.type !== "assistant")) continue;
    const content = e.message?.content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    for (const b of blocks) {
      if (b.type === "text" && b.text?.trim()) {
        steps.push({ kind: e.type === "user" ? "ask" : "say", text: b.text.trim(), ok: true, output: "" });
      } else if (b.type === "tool_use") {
        const i = b.input ?? {};
        const step: Step =
          b.name === "Bash" ? { kind: "command", text: String(i.command ?? ""), ok: true, output: "" }
          : ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(b.name)
            ? { kind: "edit", text: String(i.file_path ?? i.notebook_path ?? ""), ok: true, output: String(i.new_string ?? i.content ?? "").slice(0, 1500) }
            : { kind: "tool", text: `${b.name} ${JSON.stringify(i).slice(0, 200)}`, ok: true, output: "" };
        steps.push(step);
        open.set(b.id, step);
      } else if (b.type === "tool_result") {
        const step = open.get(b.tool_use_id);
        if (!step) continue;
        const out = typeof b.content === "string" ? b.content
          : Array.isArray(b.content) ? b.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n") : "";
        step.ok = !b.is_error && !(step.kind === "command" && hiddenFailure(step.text, out));
        if (step.kind === "command" || !step.ok) step.output = clip(out, MAX_OUTPUT);
      }
    }
  }
  return { id, cwd, steps };
}

/** Read a session of any agent from Smriti's own tables. */
export function readStoredSession(db: Database, sessionId: string): Session {
  const rows = db.prepare(
    `SELECT message_id AS at, 1 AS n, 'command' AS kind, command AS text, exit_code AS code FROM smriti_commands WHERE session_id = ?1
     UNION ALL SELECT message_id, 1, 'edit', file_path, NULL FROM smriti_file_operations
       WHERE session_id = ?1 AND operation IN ('write', 'edit', 'create')
     UNION ALL SELECT id, 0, CASE role WHEN 'user' THEN 'ask' ELSE 'say' END, content, NULL FROM memory_messages
       WHERE session_id = ?1 AND role IN ('user', 'assistant')
     ORDER BY 1, 2`
  ).all(sessionId) as { at: number; kind: Step["kind"]; text: string; code: number | null }[];
  const errors = new Map(
    (db.prepare(`SELECT message_id, message FROM smriti_errors WHERE session_id = ?`).all(sessionId) as any[])
      .map((r) => [r.message_id, r.message as string])
  );
  return {
    id: sessionId,
    cwd: null,
    steps: rows.map((r) => {
      const error = r.kind === "command" ? errors.get(r.at) : undefined;
      return { kind: r.kind, text: r.text, ok: !error && !r.code, output: error ?? "" };
    }),
  };
}

/** "pytest | tail" exits 0 even when the tests failed. */
export function hiddenFailure(command: string, output: string): boolean {
  if (!/\||;\s*(echo|true)|\|\|/.test(command) || !commandShape(command)) return false;
  return /^(E\s{2,}|FAILED |Traceback \(most recent|(error|Error|ERROR)(\[\w+\])?: |fatal: |npm (ERR!|error)|exit(ed)?( code| status)?[ =:]+[1-9])|\b[1-9]\d* (failed|failing)\b|: command not found|No module named|unrecognized arguments/m.test(output);
}

// =============================================================================
// Command lessons (no model needed)
// =============================================================================

/** The command itself could not run here, as opposed to running and reporting a failing test. */
const CANNOT_RUN =
  /command not found|No module named|ModuleNotFoundError|Cannot find (module|package)|unrecognized argument|unknown (option|flag|command|argument)|unexpected argument|no such (command|option|subcommand)|invalid option|missing script|not a (git|recognized)|usage:|not installed|requires? (python|node|bun|go|rust)|unsupported engine|externally-managed-environment|could not (find|resolve) .*(package|module|command|Cargo\.toml|package\.json)|No (tests|test files) found|not in PATH|ENOENT.*package\.json/i;
/** Files the agent made for itself will not be there next time. */
const THROWAWAY = /\/tmp\/|\/var\/folders\/|mktemp/;
const SETS_UP =
  /\b(install|sync|build|generate|codegen|gen|migrate|setup|bootstrap|compile|submodule|restore|prepare|venv|activate)\b/;
const runnerOf = (shape: string) => shape.replace(/^(npm|pnpm|yarn|bun)( run)? /, "js ");

/** Commands that could not run here, each with the form that later did. */
export function commandLessons(session: Session, project: string | null): LessonInput[] {
  const cmds = session.steps.filter((s) => s.kind === "command");
  const out: LessonInput[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < cmds.length; i++) {
    const bad = cmds[i]!;
    const shape = bad.ok ? null : commandShape(bad.text);
    if (!shape || seen.has(shape) || bad.text.length > 300 || !CANNOT_RUN.test(bad.output)) continue;
    const errorLine = bad.output.split("\n").find((l) => CANNOT_RUN.test(l)) ?? "";
    // A script the agent was writing itself is not a fact about the project
    if (shape === "python" && !/\.py\b/.test(bad.text)) continue;
    if (THROWAWAY.test(bad.text) || (errorLine.match(/[A-Za-z]{2,}/g)?.length ?? 0) < 2) continue;
    for (let j = i + 1; j < Math.min(cmds.length, i + 25); j++) {
      const good = cmds[j]!;
      const goodShape = commandShape(good.text);
      if (!good.ok || !goodShape || good.text.length > 300 || THROWAWAY.test(good.text)) continue;
      const again = sameCommand(good.text, bad.text);
      if (!again && runnerOf(goodShape) !== runnerOf(shape)) continue;
      const error = errorLine.trim().slice(0, 160);
      let fix = `Use \`${oneLine(good.text)}\`.`;
      if (again) {
        const setup = cmds.slice(i + 1, j).filter((c) => c.ok && SETS_UP.test(c.text) && c.text.length < 200).at(-1);
        if (!setup) break; // fixed by an edit: nothing to repeat
        fix = `Run \`${oneLine(setup.text)}\` first, then the same command works.`;
      }
      seen.add(shape);
      out.push({
        project,
        title: `\`${shape}\` does not run as is here`,
        trigger: `Running ${shape}: ${error}`,
        lesson: `\`${oneLine(bad.text)}\` fails with "${error}". ${fix}`.slice(0, MAX_LESSON_CHARS),
        errorSignature: errorSignature(errorLine),
        command: shape,
        status: "proven",
        source: "command",
        evidence: [{ sessionId: session.id, failedCommand: bad.text, passedCommand: good.text, error }],
      });
      break;
    }
  }
  return out;
}
const oneLine = (s: string) => s.replace(/\s*2>&1.*$/s, "").replace(/\s+/g, " ").trim();

// =============================================================================
// Written lessons
// =============================================================================

export type Outcome = {
  /** Did the work hold up: tests passed, the change was merged? */
  passed: boolean | null;
  /** What was wrong with it, if known (failing tests, review remarks) */
  notes?: string;
  /** The change the team ended up merging, to compare with what the agent did */
  mergedDiff?: string;
};

/** Condense a session to what a reader needs, newest parts kept in full. */
export function condense(session: Session, maxChars = 60_000): string {
  const parts = session.steps.map((s) => {
    if (s.kind === "ask") return `USER: ${clip(s.text, 6000)}`;
    if (s.kind === "say") return `AGENT: ${clip(s.text, 1200)}`;
    if (s.kind === "edit") return `EDIT ${s.text}\n${clip(s.output, 1000)}`;
    if (s.kind === "tool") return `TOOL ${s.text}${s.ok ? "" : `\nFAILED: ${clip(s.output, 500)}`}`;
    return `$ ${clip(s.text, 600)}\n${s.ok ? "" : "FAILED\n"}${clip(s.output, s.ok ? 500 : 1500)}`;
  });
  let total = parts.reduce((n, p) => n + p.length, 0);
  // Drop the least telling parts first: successful looks, oldest first
  for (let i = 1; i < parts.length && total > maxChars; i++) {
    const s = session.steps[i]!;
    if (s.ok && (s.kind === "tool" || s.kind === "command")) {
      const short = s.kind === "command" ? `$ ${s.text.slice(0, 150)}` : "";
      total -= parts[i]!.length - short.length;
      parts[i] = short;
    }
  }
  return clip(redact(parts.filter(Boolean).join("\n\n")).text, maxChars);
}

/** The prompt a model answers with lessons. Secrets are already removed. */
export function lessonPrompt(session: Session, outcome: Outcome, known: LessonRecord[] = []): string {
  const merged = outcome.mergedDiff ? clip(redact(outcome.mergedDiff).text, 30_000) : "";
  return `You write lessons for coding agents that will do OTHER tasks in this same repository. A small, cheap model will read them before it starts. Below is one finished session${merged ? " and the change the team finally merged for the same task" : ""}.

Write at most 4 lessons. Fewer is better, and none ([]) is a good answer. A lesson earns its place only if a capable agent would likely get this wrong or lose much time without it, on a different task. Good lessons are facts about THIS repository that are hard to see from the file being edited:
- a second or third place that must change together with the first (registries, exports, types, docs that tests read, generated files and the command that makes them)
- a rule the code follows everywhere that this session broke or nearly broke
- where a kind of behaviour is really decided, when the obvious file is the wrong one
- how to run the right tests or checks here, and what the output looks like when it is misleading
- an edge case this code base always handles, which reviewers or tests check
${merged ? "Compare what the agent did with what was merged. The differences that would matter again on another task are the best source.\n" : ""}
Never write: advice true in any repository ("run the tests", "read the code"), a summary of this task, the solution to this task, or anything you did not see evidence for. Name exact files, functions and commands. Say what to do, then why in a few words.

How this session ended: ${outcome.passed === null ? "unknown" : outcome.passed ? "the work was correct" : "the work was NOT correct"}.${outcome.notes ? `\n${redact(clip(outcome.notes, 4000)).text}` : ""}
${known.length ? `\nAlready known, do not repeat; if the session shows one is wrong, add {"wrong": "<id>", "quote": "..."}:\n${known.map((l) => `- [${l.id}] ${l.title}: ${l.lesson}`).join("\n")}\n` : ""}
Answer with a JSON array only. Each item:
{"title": "under 100 characters", "trigger": "when it applies: the kind of task, area, file and function names an agent would be dealing with", "lesson": "under 500 characters", "files": ["the files or folders (ending in /) where an agent at work needs this lesson: it is shown when one is opened, so name the narrowest that fits every task it helps"], "always": true only if every task in this repository needs it, "quote": "10 to 200 characters copied exactly from the text below that prove it"}

<session>
${condense(session)}
</session>
${merged ? `\n<merged_change>\n${merged}\n</merged_change>\n` : ""}`;
}

const flat = (s: string) => s.replace(/\\[nt"]/g, " ").replace(/["'`\s]+/g, " ").replace(/(^|\s)[+-](?=\s?\S)/g, " ").replace(/\s+/g, " ").toLowerCase().trim();

export type Accepted = { saved: LessonRecord[]; rejected: { title: string; why: string }[]; disputed: string[] };

/**
 * Check a model's answer and save what holds up. A lesson whose quote is not
 * in the session or the merged change is thrown away. It is proven when the
 * session's outcome is known; otherwise it waits as a candidate for a person
 * or a second session to confirm it.
 */
export function acceptLessons(
  db: Database, answer: string, session: Session, outcome: Outcome,
  opts: { project: string | null; author?: string | null }
): Accepted {
  const result: Accepted = { saved: [], rejected: [], disputed: [] };
  const from = answer.indexOf("["), to = answer.lastIndexOf("]");
  let items: any[];
  try {
    items = JSON.parse(answer.slice(from, to + 1));
    if (!Array.isArray(items)) throw 0;
  } catch {
    throw new Error("The model did not answer with a JSON array.");
  }
  const source = flat(condense(session, 1e9) + "\n" + redact(outcome.mergedDiff ?? "").text + "\n" + redact(outcome.notes ?? "").text);
  const known = listLessons(db, { project: opts.project });
  for (const it of items.slice(0, 6)) {
    const quote = typeof it?.quote === "string" ? flat(it.quote) : "";
    const backed = quote.length >= 10 && source.includes(quote);
    if (it?.wrong) {
      if (backed && known.some((l) => l.id === it.wrong)) result.disputed.push(it.wrong);
      continue;
    }
    const title = String(it?.title ?? "").trim();
    const reject = (why: string) => result.rejected.push({ title, why });
    if (!title || typeof it.lesson !== "string" || typeof it.trigger !== "string") { reject("incomplete"); continue; }
    if (!backed) { reject("its quote is not in the session"); continue; }
    if (it.lesson.length > MAX_LESSON_CHARS) { reject("too long"); continue; }
    const twin = known.find((l) => nearlySame(l, it));
    if (twin) {
      // Seen in a second session: that confirms it
      result.saved.push(saveLesson(db, { ...twin, status: twin.status === "retired" ? "retired" : "proven", evidence: [{ sessionId: session.id, quote: it.quote }] }));
      continue;
    }
    result.saved.push(saveLesson(db, {
      project: opts.project, title, trigger: it.trigger, lesson: it.lesson,
      files: Array.isArray(it.files) ? it.files.filter((f: unknown) => typeof f === "string") : [],
      always: it.always === true, source: "model", author: opts.author ?? null,
      status: outcome.passed !== null ? "proven" : "candidate",
      evidence: [{ sessionId: session.id, quote: it.quote }],
    }));
  }
  return result;
}

function nearlySame(a: LessonRecord, b: { title: string; lesson: string }): boolean {
  const x = keywords(`${a.title} ${a.lesson}`), y = keywords(`${b.title} ${b.lesson}`);
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / Math.max(1, x.size + y.size - shared) > 0.6;
}

// =============================================================================
// After a session
// =============================================================================

/**
 * Judge the lessons that were given in this session: one helped if its failure
 * did not come back, and failed if the same error showed up again afterwards.
 * Lessons without an error to watch for are not judged here.
 */
export function judgeUses(db: Database, session: Session): void {
  const uses = db.prepare(
    `SELECT u.lesson_id, l.error_signature AS sig, l.command FROM smriti_lesson_uses u JOIN smriti_lessons l ON l.id = u.lesson_id
     WHERE u.session_id = ? AND u.outcome IS NULL AND l.error_signature IS NOT NULL`
  ).all(session.id) as { lesson_id: string; sig: string; command: string | null }[];
  for (const u of uses) {
    const cmds = session.steps.filter((s) => s.kind === "command" && commandShape(s.text) === u.command);
    if (cmds.length === 0) continue;
    const again = cmds.filter((s) => !s.ok && errorSignature(s.output.split("\n").find((l) => CANNOT_RUN.test(l)) ?? s.output) === u.sig).length;
    // One failure may be what brought the lesson up; a second means it did not help
    if (again >= 2) recordOutcome(db, u.lesson_id, session.id, "failed");
    else if (cmds.at(-1)!.ok) recordOutcome(db, u.lesson_id, session.id, "helped");
  }
}

/** Learn what needs no model. Safe to run again on a session that has grown. */
export function learnCommands(db: Database, session: Session, project: string | null, author?: string | null): LessonRecord[] {
  const saved = commandLessons(session, project).map((l) => saveLesson(db, { ...l, author: author ?? null }));
  judgeUses(db, session);
  db.prepare(`INSERT INTO smriti_lesson_sessions (session_id, last_message_id, learned_at) VALUES (?, ?, ?)
              ON CONFLICT(session_id) DO UPDATE SET last_message_id = excluded.last_message_id, learned_at = excluded.learned_at`)
    .run(session.id, session.steps.length, new Date().toISOString());
  return saved;
}
