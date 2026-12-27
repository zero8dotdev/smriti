import { test, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initializeLessonTables, saveLesson, getLesson, pickLessons, recordShown, recordOutcome, commandShape,
  errorSignature, sameCommand, setLessonStatus,
} from "../src/learn/lessons";
import { acceptLessons, commandLessons, judgeUses, lessonPrompt, readClaudeTranscript, type Session, type Step } from "../src/learn/mine";
import { exportLessons, importLessons } from "../src/learn/share-lessons";
import { withHooks, writeHooks } from "../src/learn/install-hooks";
import { projectOf } from "../src/learn/project";
import { handleHook } from "../src/hook";

let db: Database;
beforeEach(() => { db = new Database(":memory:"); initializeLessonTables(db); });

const cmd = (text: string, ok = true, output = ""): Step => ({ kind: "command", text, ok, output });
const edit = (text: string, output = ""): Step => ({ kind: "edit", text, ok: true, output });
const session = (...steps: Step[]): Session => ({ id: "s1", cwd: null, steps });
const lesson = (o: any = {}) => saveLesson(db, {
  project: "a/b", title: "Register new parsers", trigger: "adding a parser for a new agent",
  lesson: "Add it to PARSERS in src/registry.ts too.", status: "proven", ...o,
});

test("commandShape names what a command does", () => {
  expect(commandShape("cd app && FOO=1 python -m pytest -x tests/a.py")).toBe("pytest");
  expect(commandShape("timeout 60 uv run pytest | tail -5")).toBe("pytest");
  expect(commandShape("npm run build -- --watch")).toBe("npm run build");
  expect(commandShape(`git commit -m "a && b; c"`)).toBe("git commit");
  expect(commandShape("ls -la | grep foo")).toBe(null);
});

test("errorSignature is the same for the same mistake on another run", () => {
  const a = errorSignature('Bash: Exit code 1\nTraceback (most recent call last):\n  File "/home/x/a.py", line 3\nModuleNotFoundError: No module named \'yaml\'');
  expect(a).toBe("ModuleNotFoundError: No module named 'yaml'");
  expect(errorSignature("error: cannot open /tmp/run-1/config.json after 31ms")).toBe(errorSignature("error: cannot open /var/x/config.json after 7ms"));
});

test("learns a command that could not run and the form that did", () => {
  const [l, ...rest] = commandLessons(session(
    cmd("pytest tests/a.py", false, "Exit code 4\nerror: unrecognized arguments: --cov"),
    cmd("cat setup.cfg"),
    cmd("python -m pytest -p no:cov tests/a.py", true, "3 passed"),
  ), "a/b");
  expect(rest).toEqual([]);
  expect(l!.lesson).toContain("python -m pytest -p no:cov tests/a.py");
  expect(l!.status).toBe("proven");
});

test("learns the setup step when the same command works afterwards", () => {
  const [l] = commandLessons(session(
    cmd("bun test", false, "Cannot find module '../qmd/src/index'"),
    cmd("git submodule update --init"),
    cmd("bun test", true, "412 pass"),
  ), "a/b");
  expect(l!.lesson).toContain("Run `git submodule update --init` first");
});

test("a failing test that an edit fixed is not a command lesson", () => {
  expect(commandLessons(session(
    cmd("pytest tests/a.py", false, "FAILED tests/a.py::test_x - AssertionError: 1 != 2"),
    edit("src/a.py"),
    cmd("pytest tests/b.py", true, "1 passed"),
  ), "a/b")).toEqual([]);
  expect(commandLessons(session(
    cmd("pytest", false, "ModuleNotFoundError: No module named 'app.new'"),
    edit("src/new.py"),
    cmd("pytest", true, "1 passed"),
  ), "a/b")).toEqual([]);
});

test("only proven lessons of this project are given, once per session", () => {
  const l = lesson();
  lesson({ title: "Parsers waiting", lesson: "Candidate about a parser agent.", status: "candidate" });
  lesson({ project: "other/repo", lesson: "Other parser agent advice." });
  const ask = { kind: "task", text: "Add a parser for the Zed agent" } as const;
  expect(pickLessons(db, ask, { project: "a/b", sessionId: "s" }).map((x) => x.id)).toEqual([l.id]);
  recordShown(db, [l], "s", "task");
  expect(pickLessons(db, ask, { project: "a/b", sessionId: "s" })).toEqual([]);
  expect(pickLessons(db, ask, { project: "a/b", sessionId: "s2" }).length).toBe(1);
});

test("plural, tense and camelCase do not hide a match", () => {
  const l = lesson({ title: "Totals are cached", trigger: "invoices, rateLimit, caching totals", lesson: "Purge them." });
  for (const text of ["Cache the invoice", "Raise the rate limit", "The invoice total is wrong"])
    expect(pickLessons(db, { kind: "task", text }, { project: "a/b" }).map((x) => x.id)).toEqual([l.id]);
});

test("an unrelated task gets nothing", () => {
  lesson();
  expect(pickLessons(db, { kind: "task", text: "Fix the typo in the pricing page" }, { project: "a/b" })).toEqual([]);
});

test("a lesson that keeps failing is retired and stays retired", () => {
  const l = lesson();
  for (const s of ["1", "2", "3"]) { recordShown(db, [l], s, "task"); recordOutcome(db, l.id, s, "failed"); recordOutcome(db, l.id, s, "failed"); }
  expect(getLesson(db, l.id)).toMatchObject({ status: "retired", failed: 3, shown: 3 });
  lesson();
  expect(getLesson(db, l.id)!.status).toBe("retired");
});

test("a written lesson must quote the session word for word", () => {
  const s = session(edit("src/registry.ts", "export const PARSERS = [claude, codex];"), cmd("bun test", true, "9 pass"));
  const item = { title: "Register parsers", trigger: "adding a parser", lesson: "Add it to PARSERS.", files: ["src/registry.ts"] };
  const answer = JSON.stringify([
    { ...item, quote: "export const PARSERS = [claude" },
    { ...item, title: "Invented", lesson: "Always call frobnicate().", quote: "frobnicate() is required" },
  ]);
  const r = acceptLessons(db, "Here you go:\n" + answer, s, { passed: true }, { project: "a/b" });
  expect(r.saved.map((l) => [l.title, l.status])).toEqual([["Register parsers", "proven"]]);
  expect(r.rejected).toEqual([{ title: "Invented", why: "its quote is not in the session" }]);
  const unsure = acceptLessons(db, JSON.stringify([{ ...item, title: "Something else entirely", lesson: "Different words about claude codex ordering.", quote: "PARSERS = [claude, codex]" }]), s, { passed: null }, { project: "a/b" });
  expect(unsure.saved[0]!.status).toBe("candidate");
});

test("the prompt carries the outcome and the merged change", () => {
  const p = lessonPrompt(session(cmd("make")), { passed: false, notes: "test_x failed", mergedDiff: "+ registry.add(x)" });
  expect(p).toContain("NOT correct");
  expect(p).toContain("registry.add(x)");
});

test("judges a command lesson by whether its error came back", () => {
  const l = lesson({ errorSignature: "error: unrecognized arguments: --cov", command: "pytest" });
  recordShown(db, [l], "s1", "start");
  const bad = cmd("pytest --cov", false, "error: unrecognized arguments: --cov");
  judgeUses(db, session(bad, bad));
  expect(getLesson(db, l.id)!.failed).toBe(1);
  recordShown(db, [l], "s2", "start");
  judgeUses(db, { ...session(cmd("pytest", true)), id: "s2" });
  expect(getLesson(db, l.id)!.helped).toBe(1);
});

test("hooks: start, task, failure, then learning from the transcript", () => {
  const dir = mkdtempSync(join(tmpdir(), "smriti-hook-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "config"), `[remote "origin"]\n\turl = git@github.com:Acme/App.git\n`);
  expect(projectOf(join(dir))).toBe("acme/app");
  const t = join(dir, "t.jsonl");
  const line = (o: any) => JSON.stringify({ sessionId: "one", cwd: dir, ...o });
  const use = (id: string, command: string) => line({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
  const res = (id: string, content: string, is_error = false) => line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });
  writeFileSync(t, [use("1", "npm test"), res("1", "Exit code 1\nnpm error Missing script: \"test\"", true), use("2", "pnpm run test"), res("2", "ok")].join("\n") + '\n{"half');
  expect(readClaudeTranscript(t).steps.length).toBe(2);
  expect(handleHook(db, { hook_event_name: "Stop", session_id: "one", cwd: dir, transcript_path: t })).toBe("");
  const next = { session_id: "two", cwd: dir };
  expect(handleHook(db, { ...next, hook_event_name: "SessionStart", source: "startup" })).toContain("pnpm run test");
  expect(handleHook(db, { ...next, hook_event_name: "PostToolUseFailure", tool_input: { command: "npm test" }, error: "npm error Missing script: \"test\"" })).toBe("");
  expect(handleHook(db, { session_id: "three", cwd: dir, hook_event_name: "PostToolUseFailure", tool_input: { command: "npm test" }, error: "Exit code 1\nnpm error Missing script: \"test\"" })).toContain("pnpm run test");
});

test("hook installation keeps other settings and is reversible", () => {
  const mine = { model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } };
  const on = withHooks(mine, true);
  expect(on.model).toBe("x");
  expect(on.hooks.Stop.length).toBe(2);
  expect(withHooks(on, true)).toEqual(on);
  expect(withHooks(on, false)).toEqual(mine);
  const p = join(mkdtempSync(join(tmpdir(), "smriti-set-")), "settings.json");
  writeFileSync(p, "{ not json");
  expect(() => writeHooks(p, true)).toThrow();
  expect(readFileSync(p, "utf8")).toBe("{ not json");
});

test("lessons travel through .smriti/lessons.jsonl", () => {
  const dir = mkdtempSync(join(tmpdir(), "smriti-share-"));
  const l = lesson();
  lesson({ title: "Waiting", lesson: "Not proven yet", status: "candidate" });
  expect(exportLessons(db, dir, "a/b")).toBe(1);
  const other = new Database(":memory:"); initializeLessonTables(other);
  expect(importLessons(other, dir)).toBe(1);
  expect(getLesson(other, l.id)).toMatchObject({ source: "team", status: "proven", shown: 0 });
  setLessonStatus(other, l.id, "retired");
  expect(importLessons(other, dir)).toBe(0);
  expect(getLesson(other, l.id)!.status).toBe("retired");
});

test("sameCommand ignores cd and output plumbing", () => {
  expect(sameCommand("cd /x && bun test 2>&1 | tail -3", "bun  test")).toBe(true);
  expect(sameCommand("bun test a.ts", "bun test b.ts")).toBe(false);
  expect(sameCommand("cd /x && bun test 2>&1", "bun  test")).toBe(true);
});

test("a failure hidden by `; echo` or a pipe still brings up the lesson, once", () => {
  lesson({ project: "app", title: "Build needs a mode", trigger: "build.sh fails with ERROR: build mode missing (E4471)", lesson: "Run it with --mode=zeta." });
  const dir = join(mkdtempSync(join(tmpdir(), "smriti-hook-")), "app");
  mkdirSync(join(dir, ".git"), { recursive: true });
  const call = (command: string, stdout: string) =>
    handleHook(db, { hook_event_name: "PostToolUse", session_id: "s", cwd: dir, tool_input: { command }, tool_response: { stdout, stderr: "" } });
  expect(call("bash build.sh; echo exit=$?", "built\nexit=0")).toBe("");
  expect(call("bash build.sh; echo exit=$?", "ERROR: build mode missing (E4471)\nexit=3")).toContain("--mode=zeta");
  expect(call("bash build.sh; echo exit=$?", "ERROR: build mode missing (E4471)\nexit=3")).toBe("");
});

test("a lesson about a file comes up when the file is opened, also through the shell, once", () => {
  lesson({ project: "app", title: "Rates", trigger: "x", lesson: "Rates are in paise.", files: ["src/billing/rates.ts", "src/tax/"] });
  const dir = join(mkdtempSync(join(tmpdir(), "smriti-hook-")), "app");
  mkdirSync(join(dir, ".git"), { recursive: true });
  const call = (session_id: string, tool_name: string, tool_input: any) =>
    handleHook(db, { hook_event_name: "PostToolUse", session_id, cwd: dir, tool_name, tool_input, tool_response: {} });
  expect(call("a", "Read", { file_path: `${dir}/src/other.ts` })).toBe("");
  expect(call("a", "Read", { file_path: `${dir}/src/billing/rates.ts` })).toContain("paise");
  expect(call("a", "Edit", { file_path: `${dir}/src/billing/rates.ts` })).toBe("");
  expect(call("b", "Bash", { command: "sed -n 1,40p src/tax/gst.ts" })).toContain("paise");
});

test("the review sends an agent back once after a long task that changed files", () => {
  lesson({ project: "app", title: "Rates", trigger: "x", lesson: "Rates are in paise.", files: ["src/rates.ts"] });
  const root = mkdtempSync(join(tmpdir(), "smriti-review-")), dir = join(root, "app"), log = join(root, "s.jsonl");
  mkdirSync(join(dir, "src"), { recursive: true });
  Bun.spawnSync(["git", "init", "-q", dir]);
  const write = (task: string) => writeFileSync(log, [
    { type: "user", sessionId: "s", message: { content: task } },
    { type: "assistant", sessionId: "s", message: { content: [{ type: "tool_use", id: "1", name: "Write", input: { file_path: `${dir}/src/rates.ts`, content: "x" } }] } },
  ].map((x) => JSON.stringify(x)).join("\n"));
  const stop = (more: any = {}, review = true) =>
    handleHook(db, { hook_event_name: "Stop", session_id: "s", cwd: dir, transcript_path: log, ...more }, review);
  write("Rates must be positive. ".repeat(20));
  expect(stop()).toBe(""); // nothing changed in the working tree
  writeFileSync(join(dir, "src/rates.ts"), "x");
  expect(stop()).toContain("Rates must be positive.");
  expect(stop()).toContain("paise");
  expect(stop({ stop_hook_active: true })).toBe("");
  expect(stop({}, false)).toBe("");
  write("Fix the typo.");
  expect(stop()).toBe("");
});
