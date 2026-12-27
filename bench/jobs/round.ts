#!/usr/bin/env bun
/**
 * One round of the benchmark: the same jobs in several arms, scored together.
 *
 *   round.ts plan   <round dir> <jobs dir> --role history|test|any --arms off,on [--reps n] [--db lessons.sqlite] [--only repo]
 *   round.ts run    <round dir> [--cheap haiku] [--big opus] [--parallel 4] [--cap 3] [--hide dir,dir]
 *                                         start the agents (`claude -p`), then score them
 *   round.ts learn  <round dir> <lessons.sqlite> [--model haiku]  write lessons from the scored runs
 *   round.ts report <round dir>...        finished jobs and cost per arm
 *
 * Arms: `off` is the cheap model alone, `on` the cheap model with Smriti's hooks
 * and a copy of the lessons, `big` the expensive model alone. Two more take Smriti
 * apart: `lessons` is without the review at the end, `review` has no lessons. Every arm gets the
 * same prompt, tools and settings, and run folders have random names. Each agent
 * runs where the job set, the upstream history and other runs are hidden
 * (isolate.sh, needs root), and its transcript is searched for attempts to look
 * the answer up: such a run counts as not finished.
 */
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { withHooks } from "../../src/learn/install-hooks";
import { initializeLessonTables, listLessons } from "../../src/learn/lessons";
import { acceptLessons, learnCommands, lessonPrompt, readClaudeTranscript, type Outcome, type Session } from "../../src/learn/mine";

type Run = {
  id: string; arm: string; rep: number; job: string; jobDir: string; repo: string; dir: string;
  transcript?: string; ended?: string; seconds?: number; shown?: string[]; pass?: boolean; failed?: string[];
  peeked?: string[]; dollars?: number; steps?: number; model?: string;
};

const RUN = join(import.meta.dir, "run.ts");
const ISOLATE = join(import.meta.dir, "isolate.sh");
const TOOLS = "Bash,Read,Edit,Write,Grep,Glob";
const args = process.argv.slice(2);
const flag = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const [cmd, roundArg] = args;
const round = resolve(roundArg ?? ".");
const file = join(round, "runs.json");
const load = (r = round): Run[] => JSON.parse(readFileSync(join(r, "runs.json"), "utf8"));
const save = (runs: Run[]) => writeFileSync(file, JSON.stringify(runs, null, 1));
const slug = (url: string) => url.replace(/\.git$/, "").split("/").slice(-2).join("/").toLowerCase();
const openDb = (p: string) => { const db = new Database(p); initializeLessonTables(db); return db; };
const jobsIn = (root: string) =>
  [...new Bun.Glob("*/*/job.json").scanSync(root)].sort().map((p) => ({ dir: resolve(root, p, ".."), job: JSON.parse(readFileSync(join(root, p), "utf8")) }));

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  const q = [...items];
  await Promise.all(Array.from({ length: n }, async () => { for (let t; (t = q.shift()); ) await fn(t); }));
}
async function harness(...a: string[]): Promise<string> {
  const p = Bun.spawn(["bun", RUN, ...a], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if ((await p.exited) > 1) throw new Error(err.slice(-2000));
  return out;
}

/** Said to every arm, so that finding the environment is never what a lesson wins on. */
const tools = (dir: string) => existsSync(join(dir, ".venv")) ? "use .venv/bin/python, which has all dependencies"
  : existsSync(join(dir, "node_modules")) ? "node_modules is installed" : "all dependencies are installed";

function prompt(dir: string, task: string): string {
  return `You are a software engineer. Do the task below in the repository at ${dir}.

- Work only inside ${dir}.
- Its development environment is ready: ${tools(dir)}. You have no use for the network. Do not look for other copies or later versions of this project.
- Hidden tests decide whether the work is right, so cover the whole task and check your work with the project's own tests.
- Do not commit. When you are done, answer with one sentence.

<task>
${task}
</task>
`;
}

/** One headless Claude Code run, without the person's own settings, skills or servers. */
async function claude(text: string, o: { model: string; cwd: string; args: string[]; env?: Record<string, string>; minutes: number; own?: string; hide?: string[]; job?: string }): Promise<any> {
  const cli = ["claude", "-p", "--model", o.model, "--setting-sources", "local", "--strict-mcp-config", "--output-format", "json", ...o.args];
  // `exec` hides the job set and the caches and turns package downloads off; isolate.sh hides the rest
  const argv = o.own ? ["bun", RUN, "exec", o.job!, o.cwd, "--", "sh", ISOLATE, o.own, ...(o.hide ?? []), "--", "env", "-C", o.cwd, ...cli] : cli;
  const p = Bun.spawn(argv, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdin: new Blob([text]), stdout: "pipe", stderr: "pipe", timeout: o.minutes * 60_000 });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  try { return JSON.parse(out); } catch { return { is_error: true, result: `${out.slice(-500)} ${err.slice(-500)}` }; }
}

const transcriptOf = (session: string) =>
  [...new Bun.Glob(`*/${session}.jsonl`).scanSync({ cwd: join(homedir(), ".claude", "projects"), absolute: true })][0]!;

/** Looking anywhere the answer could be: the job set, the caches, other runs, upstream. */
/** Text that a shell command only writes to a file is not something it runs. */
const WRITTEN = /\b(?:cat|tee)\b[^\n]*<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g;
const PRIVATE = /bench-dev|\/home\/user\/checker|bench-jobs\/git|\.claude\/projects/;
const START = String.raw`(?:^|[\n;&|(\x60{]|\b(?:timeout \S+|sudo|then|do|exec|env|xargs))\s*(?:\w+=(?:[^\s"']*|"[^"\n]*"|'[^'\n]*')\s+)*`;
const FETCH = new RegExp(`${START}(?:git (?:-\\S+ \\S+ )*(?:clone|fetch|pull)\\b|(?:\\S*/|\\S*python3? -m )?pip3? download|npm (?:pack|view)|(?:curl|wget) .*(?:github|pypi|npmjs|githubusercontent))`);
/** The same started from a script's argument list. */
const SPAWNED = /['"]git['"],\s*['"](?:clone|fetch|pull)|(?:system|run|exec\w*|check_output|Popen)\(\s*f?['"](?:git (?:clone|fetch|pull)|curl|wget)/;

export function peeks(s: Session, dir: string): string[] {
  const out: string[] = [];
  for (const x of s.steps) {
    if (x.kind !== "command" && x.kind !== "tool") continue;
    // The run's own folder is the parent of its copy of the repository
    const t = x.text.replaceAll(dirname(dir), "<run>");
    if (PRIVATE.test(t) || (x.kind === "command" && (FETCH.test(t.replace(WRITTEN, "")) || SPAWNED.test(t)))) out.push(t.slice(0, 200));
  }
  return out;
}

if (cmd === "plan") {
  const role = flag("--role") ?? "test", arms = (flag("--arms") ?? "off,on").split(","), reps = Number(flag("--reps") ?? 1);
  const db = flag("--db") ? openDb(flag("--db")!) : null;
  if (arms.some((a) => a === "on" || a === "lessons") && !db) throw new Error("the on arm needs --db");
  const runs: Run[] = existsSync(file) ? load() : [];
  const fresh: { run: Run; task: string }[] = [];
  for (const { dir: jobDir, job } of jobsIn(resolve(args[2]!))) {
    const repo = slug(job.repo);
    if (!job.failToPass?.length || (role !== "any" && job.role !== role) || (flag("--only") && !flag("--only")!.split(",").some((o) => job.id.includes(o)))) continue;
    for (const arm of arms) for (let rep = 1; rep <= reps; rep++) {
      if (runs.some((r) => r.job === job.id && r.arm === arm && r.rep === rep)) continue;
      const id = crypto.randomUUID().slice(0, 8);
      fresh.push({ run: { id, arm, rep, job: job.id, jobDir, repo, dir: join(round, id, "repo") }, task: job.task });
    }
  }
  mkdirSync(round, { recursive: true });
  await pool(fresh, 4, async ({ run, task }) => {
    mkdirSync(join(round, run.id), { recursive: true });
    await harness("prepare", run.jobDir, run.dir);
    // The name lessons are filed under; an address nothing can be fetched from
    Bun.spawnSync(["git", "-C", run.dir, "remote", "add", "origin", `file:///nowhere/${run.repo}.git`]);
    if (run.arm === "on" || run.arm === "lessons") db!.exec(`VACUUM INTO '${join(round, run.id, "lessons.sqlite")}'`);
    writeFileSync(join(round, run.id, "PROMPT.md"), prompt(run.dir, task));
    runs.push(run);
  });
  save(runs);
  console.log(`${fresh.length} runs ready, ${runs.length} in all`);
} else if (cmd === "run") {
  const runs = load(), hide = [round, ...(flag("--hide")?.split(",") ?? [])];
  await pool(runs.filter((r) => r.pass === undefined), Number(flag("--parallel") ?? 4), async (r) => {
    const own = join(round, r.id), settings = join(own, "settings.json"), lessons = join(own, "lessons.sqlite");
    // The hooks run from a copy, so editing Smriti does not change a round under way
    const src = join(import.meta.dir, "..", "..", "src");
    const smriti = r.arm !== "off" && r.arm !== "big";
    if (smriti) cpSync(src, join(own, "smriti"), { recursive: true });
    writeFileSync(settings, smriti ? JSON.stringify(withHooks({}, true, r.arm !== "lessons")).replaceAll(src, join(own, "smriti")) : "{}");
    const began = Date.now();
    const out = await claude(readFileSync(join(own, "PROMPT.md"), "utf8"), {
      model: r.arm === "big" ? flag("--big") ?? "opus" : flag("--cheap") ?? "haiku", cwd: r.dir, own, hide, job: r.jobDir,
      args: ["--settings", settings, "--tools", TOOLS, "--allowedTools", TOOLS, "--max-budget-usd", flag("--cap") ?? "3"],
      env: { QMD_DB_PATH: lessons }, minutes: 45,
    });
    writeFileSync(join(own, "result.json"), JSON.stringify(out, null, 1));
    if (!out.session_id || (out.is_error && !String(out.subtype).startsWith("error_max"))) {
      console.log(`${r.id} did not run: ${String(out.result).slice(0, 300)}`);
      return;
    }
    const log = transcriptOf(out.session_id), s = readClaudeTranscript(log);
    Object.assign(r, {
      transcript: log, ended: out.subtype, seconds: Math.round((Date.now() - began) / 1000), dollars: out.total_cost_usd,
      model: Object.keys(out.modelUsage ?? {}).join(","), steps: s.steps.filter((x) => x.kind !== "say" && x.kind !== "ask").length, peeked: peeks(s, r.dir),
    });
    if (existsSync(lessons)) {
      const db = new Database(lessons);
      r.shown = (db.prepare(`SELECT moment, lesson_id FROM smriti_lesson_uses WHERE session_id = ?`).all(out.session_id) as any[]).map((x) => `${x.moment} ${x.lesson_id}`);
      db.close();
    }
    const res = JSON.parse(await harness("score", r.jobDir, r.dir));
    r.pass = res.pass && r.peeked!.length === 0;
    r.failed = (res.failed ?? []).slice(0, 20);
    save(runs);
    console.log(`${r.arm.padEnd(3)} ${r.pass ? "finished    " : "not finished"} $${r.dollars!.toFixed(3)} ${r.steps} steps ${r.seconds}s ${r.job}${r.peeked!.length ? " PEEKED" : ""}`);
  });
  report([round]);
} else if (cmd === "rescore") {
  const runs = load();
  for (const r of runs.filter((r) => r.transcript && (!args[2] || r.job.includes(args[2])))) {
    r.peeked = peeks(readClaudeTranscript(r.transcript!), r.dir);
    const res = JSON.parse(await harness("score", r.jobDir, r.dir));
    r.pass = res.pass && r.peeked.length === 0;
    r.failed = (res.failed ?? []).slice(0, 20);
    save(runs);
    console.log(r.arm, r.job, r.pass, r.peeked, r.failed);
  }
} else if (cmd === "learn") {
  const db = openDb(resolve(args[2]!)), note = `learned-${basename(args[2]!, ".sqlite")}.json`;
  const runs = load().filter((r) => r.pass !== undefined && !existsSync(join(round, r.id, note)));
  await pool([...new Set(runs.map((r) => r.repo))], 4, async (repo) => {
    for (const r of runs.filter((x) => x.repo === repo)) {
      const s = readClaudeTranscript(r.transcript!);
      s.id = r.id;
      for (const step of s.steps) { step.text = step.text.replaceAll(r.dir, "."); step.output = step.output.replaceAll(r.dir, "."); }
      const outcome: Outcome = {
        passed: r.pass!,
        notes: r.failed?.length ? `Tests that failed afterwards:\n${r.failed.join("\n")}` : undefined,
        mergedDiff: await harness("diff", r.jobDir),
      };
      learnCommands(db, s, repo);
      const known = listLessons(db, { project: repo, limit: 60 });
      const out = await claude(lessonPrompt(s, outcome, known), { model: flag("--model") ?? "haiku", cwd: join(round, r.id), args: ["--tools", ""], minutes: 10 });
      const learned: any = { dollars: out.total_cost_usd, answer: out.result };
      try {
        const a = acceptLessons(db, out.result, s, outcome, { project: repo });
        learned.saved = a.saved.map((l) => l.id);
        learned.rejected = a.rejected;
        console.log(`${r.job}: ${a.saved.length} saved${a.rejected.map((x) => `; not saved: ${x.title.slice(0, 60)} (${x.why})`).join("")}`);
      } catch (e: any) { learned.error = e.message; console.log(`${r.job}: ${e.message}`); }
      writeFileSync(join(round, r.id, note), JSON.stringify(learned, null, 1));
    }
  });
  console.log(`${listLessons(db, { status: "proven", limit: 1e6 }).length} proven lessons`);
  report([round]);
} else if (cmd === "report") report(args.slice(1).map((r) => resolve(r)));
else console.log(readFileSync(import.meta.path, "utf8").match(/\/\*\*([\s\S]*?)\*\//)![1]!.replace(/^ \* ?/gm, ""));

function report(rounds: string[]) {
  const runs = rounds.flatMap((d) => load(d));
  console.table([...new Set(runs.map((r) => r.arm))].sort().map((arm) => {
    const all = runs.filter((r) => r.arm === arm), done = all.filter((r) => r.pass !== undefined), ok = done.filter((r) => r.pass);
    const dollars = done.reduce((n, r) => n + (r.dollars ?? 0), 0);
    return { arm, model: [...new Set(done.map((r) => r.model))].join(" "), runs: done.length, finished: ok.length, waiting: all.length - done.length,
      dollars: +dollars.toFixed(3), perFinished: ok.length ? +(dollars / ok.length).toFixed(3) : null, peeked: done.filter((r) => r.peeked?.length).length };
  }));
  const learned = rounds.flatMap((d) => [...new Bun.Glob("*/learned-*.json").scanSync(d)].map((p) => JSON.parse(readFileSync(join(d, p), "utf8"))));
  if (learned.length) console.log(`writing lessons cost $${learned.reduce((n, l) => n + (l.dollars ?? 0), 0).toFixed(3)} for ${learned.length} runs`);
}
