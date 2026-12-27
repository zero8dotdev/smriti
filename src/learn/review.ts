/**
 * learn/review.ts - One look back before an agent says it is done
 *
 * Cheap models mostly fail long tasks on a single stated detail they never
 * checked. When a turn that changed code ends, the agent gets the task again
 * with the lessons about the files it changed, and one more round to compare.
 */

import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { formatLessons, pickLessons } from "./lessons";
import type { Session } from "./mine";

/** Below this a task is a quick request and is left alone. */
const MIN_TASK_CHARS = 300;
const MAX_TASK_CHARS = 7000;

export function changedFiles(cwd: string): string[] {
  const r = spawnSync("git", ["-C", cwd, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8", timeout: 5000 });
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean).map((l) => l.slice(3).replace(/^.* -> /, "").replace(/^"|"$/g, "")) : [];
}

/** The text that sends the agent back once, or "" to let it finish. */
export function reviewText(db: Database, session: Session, cwd: string, project: string): string {
  const from = session.steps.findLastIndex((s) => s.kind === "ask");
  const task = session.steps[from]?.text ?? "";
  const work = session.steps.slice(from + 1);
  if (task.length < MIN_TASK_CHARS) return "";
  // Agents also edit through the shell, which only the working tree shows
  if (!work.some((s) => s.kind === "edit") && work.filter((s) => s.kind === "command").length < 8) return "";
  const files = changedFiles(cwd);
  if (files.length === 0) return "";
  const lessons = pickLessons(db, { kind: "file", text: files.join("\n") }, { project, limit: 5 });
  return `Smriti review, once before this work ends. The task was:

<task>
${task.length > MAX_TASK_CHARS ? `${task.slice(0, MAX_TASK_CHARS)}\n[...]` : task}
</task>

Compare the change with it statement by statement. For each thing it says must happen, must not happen or must stay as it was, run a small check of exactly that case: every example, limit, default, name and combination it mentions. A passing test suite does not show this, because the suite was written before the task. Fix what differs, then finish. If everything holds, answer as you were going to.${lessons.length ? `\n\n${formatLessons(lessons, "file")}` : ""}`;
}
