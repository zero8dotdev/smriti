#!/usr/bin/env bun
/**
 * hook.ts - What Claude Code runs at each moment of a session
 *
 *   bun src/hook.ts            reads the hook's JSON on stdin
 *
 * Start of a session or subagent, a new task, a failed command: print the
 * lessons that fit. End of a turn: learn from what happened. Opens the database
 * directly instead of through QMD, so it answers in tens of milliseconds, and
 * never gets in the way: any error here means no output and exit code 0.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { QMD_DB_PATH, AUTHOR } from "./config";
import { projectOf } from "./learn/project";
import { initializeLessonTables, pickLessons, recordShown, formatLessons, type Moment } from "./learn/lessons";
import { reviewText } from "./learn/review";
import { hiddenFailure, learnCommands, readClaudeTranscript } from "./learn/mine";

export function openLessonDb(path = QMD_DB_PATH): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec("PRAGMA busy_timeout = 2000");
  initializeLessonTables(db);
  return db;
}

/** More than this in one session and the agent reads lessons instead of code. */
const MAX_FILE_LESSONS = 4;

/** Answer one hook call. Returns the text for the agent, or "" for nothing. */
export function handleHook(db: Database, input: any, review = false): string {
  const project = projectOf(input.cwd || process.cwd());
  // A subagent has its own context, so it needs its own copy of a lesson
  const sessionId = String(input.agent_id || input.session_id || "");
  let moment: Moment | null = null;
  switch (input.hook_event_name) {
    case "SessionStart":
    case "SubagentStart":
      moment = { kind: "start" };
      // After a compaction or /clear the earlier lessons are gone from context
      if (input.source === "compact" || input.source === "clear")
        db.prepare(`DELETE FROM smriti_lesson_uses WHERE session_id = ? AND outcome IS NULL`).run(sessionId);
      break;
    case "UserPromptSubmit":
      moment = { kind: "task", text: String(input.prompt ?? "") };
      break;
    case "PostToolUseFailure":
      moment = { kind: "failure", command: input.tool_input?.command, error: String(input.error ?? "") };
      break;
    case "PostToolUse": {
      // `make | tail` and `make; echo $?` fail without the tool reporting it
      const r = input.tool_response, out = typeof r === "string" ? r : [r?.stdout, r?.stderr].filter(Boolean).join("\n");
      const i = input.tool_input ?? {}, command = String(i.command ?? "");
      if (hiddenFailure(command, out)) moment = { kind: "failure", command, error: out };
      if (moment && pickLessons(db, moment, { project, sessionId }).length) break;
      // Reading or changing a file is when a lesson about it is wanted
      const given = db.prepare(`SELECT COUNT(*) AS n FROM smriti_lesson_uses WHERE session_id = ? AND moment = 'file'`).get(sessionId) as { n: number };
      if (given.n >= MAX_FILE_LESSONS) return "";
      moment = { kind: "file", text: command || [i.file_path, i.path, i.glob].filter(Boolean).join(" ") };
      break;
    }
    case "Stop":
    case "SubagentStop": {
      const path = input.agent_transcript_path || input.transcript_path;
      if (!path || !existsSync(path)) return "";
      const session = readClaudeTranscript(path);
      learnCommands(db, session, project, AUTHOR);
      // stop_hook_active: the agent is already back from a review
      return review && input.hook_event_name === "Stop" && !input.stop_hook_active ? reviewText(db, session, input.cwd, project) : "";
    }
  }
  if (!moment) return "";
  const lessons = pickLessons(db, moment, { project, sessionId });
  recordShown(db, lessons, sessionId, moment.kind);
  return formatLessons(lessons, moment.kind);
}

if (import.meta.main) {
  try {
    const input = JSON.parse(await Bun.stdin.text());
    const text = handleHook(openLessonDb(), input, process.argv.includes("--review"));
    if (text && input.hook_event_name === "Stop") console.log(JSON.stringify({ decision: "block", reason: text }));
    else if (text)
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: text } }));
  } catch (err) {
    if (process.env.SMRITI_DEBUG) console.error(err);
  }
  process.exit(0);
}
