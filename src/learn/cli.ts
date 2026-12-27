/**
 * learn/cli.ts - `smriti learn`, `smriti lessons` and `smriti hooks`
 */

import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { AUTHOR, OLLAMA_MODEL } from "../config";
import { callOllama } from "../team/ollama";
import { userSettings, writeHooks } from "./install-hooks";
import {
  deleteLesson, formatLessons, getLesson, listLessons, pickLessons, saveLesson, setLessonStatus,
  type LessonRecord, type LessonStatus,
} from "./lessons";
import { acceptLessons, lessonPrompt, learnCommands, readClaudeTranscript, readStoredSession, type Outcome, type Session } from "./mine";
import { projectOf } from "./project";

const USAGE = `Learn from sessions
  smriti learn <session id | transcript.jsonl>   Learn from one session
      --passed | --failed      How the work turned out (tests, review)
      --notes <text>           What was wrong with it
      --merged <commit>        Compare with the change the team merged
      --prompt                 Print the prompt for a model instead of asking one
      --answer <file | ->      Use this model answer
  smriti learn --recent [n]    Command lessons from the latest n stored sessions (no model)

Lessons
  smriti lessons                          List them (--status candidate, --all, --json)
  smriti lessons for "<task>"             What an agent would be given for this task
  smriti lessons for-error "<error>"      What it would be given after this error
  smriti lessons show|approve|retire|delete <id>
  smriti lessons add --title .. --when .. --lesson .. [--always]

Hooks for Claude Code
  smriti hooks install | uninstall [--project] [--review]
      --review   Send the agent back once, before it ends a longer task, to
                 compare its change with the task. Costs one more round.

Written lessons use the command in SMRITI_LEARN_CMD (prompt on stdin, answer on
stdout; for example "claude -p"), or Ollama when QMD_MEMORY_MODEL is set.`;

export async function runLearnCommand(args: string[], db: Database): Promise<void> {
  const has = (f: string) => args.includes(f);
  const arg = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
  const project = arg("--project") && !arg("--project")!.startsWith("--") ? arg("--project")! : projectOf(process.cwd());
  const [cmd, sub] = args;
  if (has("--help")) return console.log(USAGE);

  if (cmd === "hooks") {
    if (sub !== "install" && sub !== "uninstall") return console.log(USAGE);
    const { path, backup } = writeHooks(has("--project") ? ".claude/settings.json" : userSettings(), sub === "install", has("--review"));
    console.log(`${sub === "install" ? "Added Smriti's hooks to" : "Removed Smriti's hooks from"} ${path}${backup ? ` (previous version: ${backup})` : ""}`);
    return;
  }

  if (cmd === "lessons") {
    const id = args[2];
    if (sub === "for" || sub === "for-error") {
      if (!id) return console.log(USAGE);
      const moment = sub === "for" ? ({ kind: "task", text: id } as const) : ({ kind: "failure", error: id, command: arg("--command") } as const);
      const start = sub === "for" ? pickLessons(db, { kind: "start" }, { project }) : [];
      const more = pickLessons(db, moment, { project }).filter((l) => !start.some((s) => s.id === l.id));
      if (has("--json")) return console.log(JSON.stringify([...start, ...more], null, 2));
      console.log([formatLessons(start, "start"), formatLessons(more, moment.kind)].filter(Boolean).join("\n\n") || "Nothing fits.");
      return;
    }
    if (sub === "add") {
      const l = saveLesson(db, {
        project: has("--everywhere") ? null : project, title: arg("--title") ?? "", trigger: arg("--when") ?? "", lesson: arg("--lesson") ?? "",
        always: has("--always"), status: "proven", source: "person", author: AUTHOR,
      });
      return console.log(`Saved ${l.id}`);
    }
    if (sub === "show" || sub === "approve" || sub === "retire" || sub === "delete") {
      const l = id ? getLesson(db, id) : null;
      if (!l) throw new Error(`No lesson ${id ?? "given"}`);
      if (sub === "show") return console.log(JSON.stringify(l, null, 2));
      if (sub === "delete") deleteLesson(db, l.id);
      else setLessonStatus(db, l.id, sub === "approve" ? "proven" : "retired");
      return console.log(`${sub === "approve" ? "Approved" : sub === "retire" ? "Retired" : "Deleted"} ${l.id}: ${l.title}`);
    }
    const list = listLessons(db, { project: has("--all") ? null : project, status: arg("--status") as LessonStatus | undefined });
    if (has("--json")) return console.log(JSON.stringify(list, null, 2));
    if (!list.length) return console.log(`No lessons yet for ${project}. Try: smriti learn --recent`);
    for (const l of list) console.log(line(l));
    return;
  }

  // learn
  if (has("--recent")) {
    const n = Number(arg("--recent")) || 50;
    const rows = db.prepare(
      `SELECT s.id, m.project_id AS project FROM memory_sessions s LEFT JOIN smriti_session_meta m ON m.session_id = s.id
       WHERE s.active = 1 ORDER BY s.updated_at DESC LIMIT ?`
    ).all(n) as { id: string; project: string | null }[];
    const saved = rows.flatMap((r) => {
      const path = r.project && (db.prepare(`SELECT path FROM smriti_projects WHERE id = ?`).get(r.project) as any)?.path;
      return learnCommands(db, readStoredSession(db, r.id), path && existsSync(path) ? projectOf(path) : r.project, AUTHOR);
    });
    console.log(`Read ${rows.length} sessions, learned ${new Set(saved.map((l) => l.id)).size} command lessons.`);
    for (const l of saved) console.log(line(l));
    return;
  }
  if (!sub || sub.startsWith("--")) return console.log(USAGE);
  const session: Session = existsSync(sub) ? readClaudeTranscript(sub) : readStoredSession(db, sub);
  if (!session.steps.length) throw new Error(`Nothing to learn from: ${sub} has no messages`);
  const merged = arg("--merged");
  const outcome: Outcome = {
    passed: has("--passed") ? true : has("--failed") ? false : null,
    notes: arg("--notes"),
    mergedDiff: merged ? mergedDiff(merged) : undefined,
  };
  const known = listLessons(db, { project, limit: 60 }).filter((l) => l.status !== "retired");
  if (has("--prompt")) return console.log(lessonPrompt(session, outcome, known));

  const commands = learnCommands(db, session, project, AUTHOR);
  for (const l of commands) console.log(line(l));
  const answer = arg("--answer") === "-" ? await Bun.stdin.text()
    : arg("--answer") ? readFileSync(arg("--answer")!, "utf8")
    : await askModel(lessonPrompt(session, outcome, known));
  if (answer === null) return console.log("No model set up, so only command lessons were learned. See: smriti learn --help");
  const r = acceptLessons(db, answer, session, outcome, { project, author: AUTHOR });
  for (const l of r.saved) console.log(line(l));
  for (const x of r.rejected) console.log(`  not saved: ${x.title || "(untitled)"}: ${x.why}`);
  for (const id of r.disputed) console.log(`  this session disagrees with ${id}. To stop using it: smriti lessons retire ${id}`);
}

function line(l: LessonRecord): string {
  const use = l.shown ? `, given ${l.shown}×${l.helped || l.failed ? `, helped ${l.helped}, failed ${l.failed}` : ""}` : "";
  return `${l.id}  ${l.status}${use}\n  ${l.title}\n  ${l.lesson.replace(/\n+/g, " ")}`;
}

function mergedDiff(commit: string): string {
  if (!/^[\w./~^-]+$/.test(commit) || commit.startsWith("-")) throw new Error(`Not a commit: ${commit}`);
  const p = Bun.spawnSync(["git", "show", "--format=%s%n%b", "--stat", "--patch", commit]);
  if (p.exitCode !== 0) throw new Error(p.stderr.toString().trim());
  return p.stdout.toString();
}

async function askModel(prompt: string): Promise<string | null> {
  const cmd = process.env.SMRITI_LEARN_CMD;
  if (cmd) {
    const p = Bun.spawn(["sh", "-c", cmd], { stdin: new Blob([prompt]), stdout: "pipe", stderr: "inherit" });
    const out = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) throw new Error(`SMRITI_LEARN_CMD failed: ${cmd}`);
    return out;
  }
  return OLLAMA_MODEL ? callOllama(prompt, { temperature: 0.2 }) : null;
}
