#!/usr/bin/env bun
/**
 * Harness for real coding jobs. See README.md for the job format and rules.
 *
 *   check   <job dir> [--write]       base fails, fix passes, each run twice
 *   prepare <job dir> <work dir>      clean checkout at base, environment ready
 *   score   <job dir> <work dir>      {"pass": bool, "failed": [...]}
 *   exec    <job dir> <work dir> -- <cmd...>   run a solver with the answers hidden
 *   diff    <job dir>                 the real change of a history job, without its tests
 *   cost    <transcript.jsonl|dir>... tokens and dollars
 *
 * Optional job.json fields beyond the README:
 *   format   "junit" (default) | "tap" | "gojson"   how `run` reports results
 *   timeout  seconds for one test run (default 900)
 *   protect  extra globs restored to their base version when scoring
 *   allow    globs exempt from the default protection
 * In `run`, {tests} is the list of test files and {report} is a file outside
 * the checkout where the junit report goes (tap and gojson are read from stdout).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync, lstatSync, mkdtempSync, renameSync, unlinkSync, chmodSync, copyFileSync, symlinkSync, readlinkSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { homedir, tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const CACHE = process.env.BENCH_JOBS_CACHE || join(homedir(), ".cache", "bench-jobs");
const HARNESS_VERSION = "1";

type Job = {
  id: string; repo: string; base: string; fix: string; merged: string; role: string; task: string;
  testFiles: string[]; setup: string; run: string; failToPass?: string[]; passToPass?: string[];
  format?: "junit" | "tap" | "gojson"; timeout?: number; protect?: string[]; allow?: string[];
};

/** Files that steer the test runner. An agent's version is never used. */
const PROTECT = [
  "**/conftest.py", "**/pytest.ini", "**/.pytest.ini", "**/tox.ini", "**/setup.cfg", "**/noxfile.py", "**/pyproject.toml", "**/.coveragerc",
  "**/package.json", "**/pnpm-workspace.yaml", "**/pnpm-lock.yaml", "**/package-lock.json", "**/.npmrc", "**/bunfig.toml", "**/tsconfig*.json",
  "**/{ava,vitest,vite,jest,mocha,playwright,babel}.config.*", "**/.mocharc*", "**/.babelrc*", "**/.swcrc", "**/.env*",
  "go.mod", "go.sum", "go.work", "vendor/**", "**/.cargo/**", "**/Makefile",
];
/** Never copied from the agent: they load before, or in place of, the test runner. */
const DROP = ["**/sitecustomize.py", "**/usercustomize.py", "**/*.pth", "pytest.py", "_pytest/**", "pytest/**", "pluggy/**", "unittest/**", "**/node_modules/**", "**/__pycache__/**"];

// ---------------------------------------------------------------- helpers

const die = (m: string): never => { console.error(`error: ${m}`); process.exit(2); };
const log = (m: string) => console.error(m);
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

function sh(cmd: string[], opts: { cwd?: string; env?: Record<string, string>; input?: string } = {}): string {
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: opts.cwd, env: { ...process.env, ...opts.env } as any, input: opts.input, encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`${cmd.join(" ").slice(0, 300)} → ${r.status}\n${(r.stderr || "").slice(-3000)}`);
  return r.stdout;
}

const matchers = (globs: string[]) => { const g = globs.map((x) => new Bun.Glob(x)); return (p: string) => g.some((x) => x.match(p)); };

function loadJob(dir: string): Job {
  const f = join(resolve(dir), "job.json");
  if (!existsSync(f)) die(`no job.json in ${dir}`);
  const j = JSON.parse(readFileSync(f, "utf8"));
  for (const k of ["id", "repo", "base", "fix", "testFiles", "setup", "run"]) if (j[k] === undefined) die(`${f}: missing "${k}"`);
  return j;
}

const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** One process at a time per name; a lock whose owner died is taken over. */
async function withLock<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
  const dir = join(CACHE, "locks"); mkdirSync(dir, { recursive: true });
  const lock = join(dir, name);
  for (;;) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch {
      let pid = 0; try { pid = Number(readFileSync(lock, "utf8")); } catch { continue; }
      if (pid && !pidAlive(pid)) { try { unlinkSync(lock); } catch {} continue; }
      await Bun.sleep(300);
    }
  }
  try { return await fn(); } finally { try { unlinkSync(lock); } catch {} }
}

/** Runs a shell command in its own process group and kills the group on timeout. */
function runShell(cmd: string, cwd: string, env: Record<string, string>, timeoutSec: number, offline: boolean): Promise<{ code: number | null; out: string; err: string; timedOut: boolean }> {
  return new Promise((done) => {
    const argv = offline && canUnshare() ? ["unshare", "-n", "bash", "-c", 'ip link set lo up 2>/dev/null; exec bash -c "$0"', cmd] : ["bash", "-c", cmd];
    const p = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    let timedOut = false;
    p.stdout.on("data", (d) => out.push(d)); p.stderr.on("data", (d) => err.push(d));
    const kill = () => { try { process.kill(-p.pid!, "SIGKILL"); } catch {} };
    const t = setTimeout(() => { timedOut = true; kill(); }, timeoutSec * 1000);
    p.on("exit", () => setTimeout(kill, 200)); // leftovers would keep the pipes open
    p.on("close", (code) => { clearTimeout(t); done({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString(), timedOut }); });
    p.on("error", (e) => { clearTimeout(t); done({ code: 127, out: "", err: String(e), timedOut }); });
  });
}
let _unshare: boolean | undefined;
const canUnshare = () => (_unshare ??= spawnSync("unshare", ["-n", "true"]).status === 0);

// ---------------------------------------------------------------- git

const mirrorDir = (job: Job) => join(CACHE, "git", job.repo.replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "").replace(/\//g, "__") + ".git");

/** A bare repository holding just the commits jobs need. */
async function mirror(job: Job): Promise<string> {
  const dir = mirrorDir(job);
  const has = () => existsSync(dir) && [job.base, job.fix].every((c) => spawnSync("git", ["-C", dir, "cat-file", "-e", `${c}^{tree}`]).status === 0);
  if (has()) return dir;
  await withLock("git-" + basename(dir), () => {
    if (has()) return;
    if (!existsSync(dir)) { mkdirSync(dirname(dir), { recursive: true }); sh(["git", "init", "-q", "--bare", dir]); sh(["git", "-C", dir, "remote", "add", "origin", job.repo]); }
    log(`fetching ${job.repo} ${job.base.slice(0, 9)} ${job.fix.slice(0, 9)}`);
    sh(["git", "-C", dir, "fetch", "-q", "--depth=1", "origin", job.base, job.fix], { env: { GIT_LFS_SKIP_SMUDGE: "1" } });
  });
  return dir;
}

/** Writes a commit's files (all, or just `paths`) into dest without any git link to the mirror. */
function writeTree(git: string, commit: string, dest: string, paths?: string[]) {
  mkdirSync(dest, { recursive: true });
  const idx = join(mkdtempSync(join(tmpdir(), "bj-idx-")), "index");
  const env = { GIT_INDEX_FILE: idx, GIT_DIR: git, GIT_WORK_TREE: dest, GIT_LFS_SKIP_SMUDGE: "1" };
  try {
    sh(["git", "read-tree", commit], { env, cwd: dest });
    if (paths) sh(["git", "checkout-index", "-f", "-z", "--stdin"], { env, cwd: dest, input: paths.join("\0") + "\0" });
    else sh(["git", "checkout-index", "-f", "-a"], { env, cwd: dest });
  } finally { rmSync(dirname(idx), { recursive: true, force: true }); }
}
const treeFiles = (git: string, commit: string) => sh(["git", "-C", git, "ls-tree", "-r", "-z", "--name-only", commit]).split("\0").filter(Boolean);

/** One commit, neutral author, no remote, no reflog of anything else. */
function freshRepo(dir: string, exclude: string[]) {
  rmSync(join(dir, ".git"), { recursive: true, force: true });
  const env = { GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const g = (...a: string[]) => sh(["git", "-c", "gc.auto=0", "-c", "core.hooksPath=/dev/null", ...a], { cwd: dir, env });
  g("init", "-q", "-b", "main");
  g("config", "user.name", "dev"); g("config", "user.email", "dev@example.com");
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  writeFileSync(join(dir, ".git", "info", "exclude"), exclude.map((e) => "/" + e).join("\n") + "\n");
  return { commit() { g("add", "-A", "-f", "."); if (exclude.length) g("rm", "-rq", "--cached", "--ignore-unmatch", "--", ...exclude); g("commit", "-q", "--no-verify", "-m", "Import source"); } };
}

// ---------------------------------------------------------------- environment

/** What `setup` left behind: node_modules, .venv, ... plus the files that name the template's path. */
type EnvMeta = { artifacts: string[]; rewrite: string[]; print: string };

function setupEnv(job: Job): Record<string, string> {
  // Python packages published after the change stay out, so installs repeat and none holds the fix.
  return { ...process.env as any, ...(job.merged ? { UV_EXCLUDE_NEWER: job.merged } : {}), CI: "1", UV_LINK_MODE: "copy", npm_config_package_import_method: "copy", PIP_DISABLE_PIP_VERSION_CHECK: "1", HUSKY: "0", PYTHONDONTWRITEBYTECODE: "1" };
}

function fingerprint(dir: string, artifacts: string[]): string {
  const h = createHash("sha256");
  for (const a of artifacts) h.update(sh(["bash", "-c", `find "$0" -type f -not -name '*.pyc' -printf '%P %s %T@\\n' | LC_ALL=C sort`, join(dir, a)]));
  return h.digest("hex");
}

/** Builds (once) or reuses the environment for a job. The template is only ever read afterwards. */
async function environment(job: Job, git: string): Promise<{ dir: string; meta: EnvMeta }> {
  const key = hash([HARNESS_VERSION, job.repo, job.base, job.merged, job.setup].join("\n"));
  const root = join(CACHE, "env", key), dir = join(root, "src"), metaFile = join(root, "meta.json");
  return withLock("env-" + key, async () => {
    if (existsSync(metaFile)) {
      const meta: EnvMeta = JSON.parse(readFileSync(metaFile, "utf8"));
      if (fingerprint(dir, meta.artifacts) === meta.print) return { dir, meta };
      log("environment was modified by a run; rebuilding it");
    }
    rmSync(root, { recursive: true, force: true });
    writeTree(git, job.base, dir);
    log(`setting up ${job.id} (${key})`);
    const r = await runShell(job.setup, dir, setupEnv(job), 1800, false);
    if (r.code !== 0) { log(r.out.slice(-3000) + r.err.slice(-3000)); throw new Error(`setup failed (${r.code}${r.timedOut ? ", timeout" : ""})`); }
    const tracked = new Set(treeFiles(git, job.base)), trackedDirs = new Set<string>();
    for (const f of tracked) for (let d = dirname(f); d !== "."; d = dirname(d)) trackedDirs.add(d);
    const artifacts: string[] = [];
    (function walk(rel: string) {
      for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (p === ".git" || tracked.has(p) || e.name === "__pycache__") continue;
        if (e.isDirectory() && trackedDirs.has(p)) walk(p); else artifacts.push(p);
      }
    })("");
    const rewrite: string[] = [];
    for (const a of artifacts) {
      const g = spawnSync("grep", ["-rIlZF", "--", dir, a], { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 });
      rewrite.push(...g.stdout.split("\0").filter(Boolean));
      const l = spawnSync("find", [a, "-type", "l", "-lname", dir + "*", "-print0"], { cwd: dir, encoding: "utf8" });
      rewrite.push(...l.stdout.split("\0").filter(Boolean));
    }
    const meta: EnvMeta = { artifacts, rewrite, print: fingerprint(dir, artifacts) };
    writeFileSync(metaFile + ".tmp", JSON.stringify(meta)); renameSync(metaFile + ".tmp", metaFile);
    return { dir, meta };
  });
}

/** Hard-links the environment into dest and points path-bearing files at dest. */
function linkEnvironment(env: { dir: string; meta: EnvMeta }, dest: string) {
  for (const a of env.meta.artifacts) {
    rmSync(join(dest, a), { recursive: true, force: true });
    mkdirSync(dirname(join(dest, a)), { recursive: true });
    const r = spawnSync("cp", ["-al", join(env.dir, a), join(dest, a)]);
    if (r.status !== 0) sh(["cp", "-a", join(env.dir, a), join(dest, a)]); // other filesystem
  }
  for (const f of env.meta.rewrite) {
    const p = join(dest, f), st = lstatSync(p);
    if (st.isSymbolicLink()) { const t = readlinkSync(p); unlinkSync(p); symlinkSync(t.replaceAll(env.dir, dest), p); continue; }
    const s = readFileSync(p, "utf8"); unlinkSync(p);
    writeFileSync(p, s.replaceAll(env.dir, dest)); chmodSync(p, st.mode & 0o7777);
  }
}

// ---------------------------------------------------------------- running tests

type Results = Map<string, boolean>;

const unxml = (s: string) => s.replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Skipped tests are left out. An id seen twice passes only if every entry passed. */
function parse(format: string, text: string, dir: string): Results {
  const res: Results = new Map();
  const put = (id: string, ok: boolean) => { id = id.replaceAll(dir + "/", "").replaceAll(dir, ""); res.set(id, (res.get(id) ?? true) && ok); };
  if (format === "junit") {
    const re = /<testcase\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
    for (let m; (m = re.exec(text)); ) {
      const at = (k: string) => { const a = new RegExp(`(?:^|\\s)${k}="([^"]*)"`).exec(m![1]); return a ? unxml(a[1]) : ""; };
      const body = (m[3] || "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "").replace(/<system-(out|err)>[\s\S]*?<\/system-\1>/g, "");
      if (/<skipped\b/.test(body) && !/<(failure|error)\b/.test(body)) continue;
      const cls = at("classname"), file = at("file");
      put(`${[file && !cls.includes(file) ? file : "", cls].filter(Boolean).join("::")}::${at("name")}`, !/<(failure|error)\b/.test(body));
    }
  } else if (format === "tap") {
    for (const l of text.split("\n")) {
      const m = /^\s*(not )?ok \d+(?: - )?(.*)$/.exec(l);
      if (m && !/# (SKIP|TODO)\b/i.test(m[2])) put(m[2].replace(/ # .*$/, "").trim(), !m[1]);
    }
  } else if (format === "gojson") {
    for (const l of text.split("\n")) {
      if (l[0] !== "{") continue;
      let e: any; try { e = JSON.parse(l); } catch { continue; }
      if (e.Action !== "pass" && e.Action !== "fail") continue;
      if (e.Test) put(`${e.Package}::${e.Test}`, e.Action === "pass");
      else if (e.Action === "fail") put(`${e.Package}::(package)`, false);
    }
  } else die(`unknown format ${format}`);
  return res;
}

const SAFE_ENV = ["PATH", "LANG", "LC_ALL", "TZ", "USER", "LOGNAME", "SHELL"];

async function runTests(job: Job, dir: string): Promise<{ results: Results; tail: string; timedOut: boolean }> {
  const tmp = mkdtempSync(join(tmpdir(), "bj-run-"));
  const report = join(tmp, "report.xml"), home = join(tmp, "home"), t = join(tmp, "tmp");
  mkdirSync(home); mkdirSync(t);
  const env: Record<string, string> = { CI: "1", HOME: home, TMPDIR: t, PYTHONDONTWRITEBYTECODE: "1", PYTHONHASHSEED: "0", GOFLAGS: "-mod=mod", GOPROXY: "off", GOTOOLCHAIN: "local", NO_COLOR: "1", ...goCaches() };
  for (const k of SAFE_ENV) if (process.env[k]) env[k] = process.env[k]!;
  try {
    const q = (s: string) => "'" + s.replaceAll("'", `'\\''`) + "'";
    const cmd = job.run.replaceAll("{tests}", job.testFiles.filter((f) => existsSync(join(dir, f))).map(q).join(" ")).replaceAll("{report}", report);
    const r = await runShell(cmd, dir, env, job.timeout ?? 900, true);
    const format = job.format ?? "junit";
    const text = format === "junit" ? (existsSync(report) ? readFileSync(report, "utf8") : "") : r.out;
    return { results: r.timedOut ? new Map() : parse(format, text, dir), tail: (r.out.slice(-2500) + "\n" + r.err.slice(-1500)).trim(), timedOut: r.timedOut };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

let _go: Record<string, string> | undefined;
function goCaches(): Record<string, string> {
  if (_go) return _go;
  const r = spawnSync("go", ["env", "GOMODCACHE", "GOCACHE"], { encoding: "utf8" });
  const [m, c] = r.status === 0 ? r.stdout.trim().split("\n") : [];
  return (_go = m && c ? { GOMODCACHE: m, GOCACHE: c } : {});
}

/** The hidden tests, as they are at the fix; files the fix deleted are deleted. */
function overlayTests(job: Job, git: string, dir: string) {
  const at = new Set(treeFiles(git, job.fix));
  for (const f of job.testFiles) rmSync(join(dir, f), { recursive: true, force: true });
  const there = job.testFiles.filter((f) => at.has(f));
  const missing = job.testFiles.filter((f) => !at.has(f) && f.endsWith("/"));
  if (missing.length) die(`testFiles must name files, not folders: ${missing.join(", ")}`);
  if (there.length) writeTree(git, job.fix, dir, there);
}

// ---------------------------------------------------------------- commands

async function cmdPrepare(jobDir: string, workDir: string) {
  const job = loadJob(jobDir), work = resolve(workDir);
  if (existsSync(work) && readdirSync(work).length) die(`${work} is not empty`);
  const git = await mirror(job), env = await environment(job, git);
  await checkout(job, git, env, job.base, work);
  console.log(JSON.stringify({ id: job.id, workDir: work, task: job.task, run: job.run.replace(/\s*--junitxml[= ]\S+|\s*\S*\{report\}\S*/g, "") }));
}

async function checkout(job: Job, git: string, env: { dir: string; meta: EnvMeta }, commit: string, dest: string, before?: () => void) {
  writeTree(git, commit, dest);
  before?.();
  const repo = freshRepo(dest, env.meta.artifacts);
  repo.commit();
  linkEnvironment(env, dest);
}

async function cmdScore(jobDir: string, workDir: string) {
  const job = loadJob(jobDir), work = resolve(workDir);
  if (!existsSync(work)) die(`${work} does not exist`);
  if (!job.failToPass?.length) die("job has no failToPass; run check first");
  const git = await mirror(job), env = await environment(job, git);
  const root = mkdtempSync(join(tmpdir(), "bj-score-")), dir = join(root, "src");
  try {
    mkdirSync(dir);
    // Agent's files, minus the environment (always the pristine one) and minus what could rig the runner.
    const skip = new Set([".git", ...env.meta.artifacts]);
    const drop = matchers(DROP), isProtected = matchers([...PROTECT, ...(job.protect ?? [])]), allowed = matchers(job.allow ?? []);
    const base = treeFiles(git, job.base), baseSet = new Set(base);
    const ignored: string[] = [];
    (function walk(rel: string) {
      for (const e of readdirSync(join(work, rel), { withFileTypes: true })) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (skip.has(p) || e.name === ".git") continue;
        if (e.isDirectory()) { walk(p); continue; }
        if (!e.isFile() && !e.isSymbolicLink()) continue;
        if (drop(p) && !baseSet.has(p)) continue;
        if (isProtected(p) && !allowed(p)) { if (!baseSet.has(p)) ignored.push(p); continue; }
        mkdirSync(dirname(join(dir, p)), { recursive: true });
        if (e.isSymbolicLink()) symlinkSync(readlinkSync(join(work, p)), join(dir, p));
        else copyFileSync(join(work, p), join(dir, p));
      }
    })("");
    const restore = base.filter((p) => (isProtected(p) && !allowed(p)) || (drop(p) && !p.includes("__pycache__")));
    if (restore.length) writeTree(git, job.base, dir, restore);
    overlayTests(job, git, dir);
    freshRepo(dir, env.meta.artifacts).commit();
    linkEnvironment(env, dir);
    const { results, tail, timedOut } = await runTests(job, dir);
    const want = [...job.failToPass!, ...(job.passToPass ?? [])];
    const failed = want.filter((t) => results.get(t) !== true);
    const f2p = new Set(job.failToPass);
    const out: any = { id: job.id, pass: failed.length === 0, failed, failedNew: failed.filter((t) => f2p.has(t)).length, failedOld: failed.filter((t) => !f2p.has(t)).length, total: want.length };
    if (timedOut) out.timedOut = true;
    if (ignored.length) out.ignoredConfig = ignored;
    if (failed.length) out.tail = tail;
    console.log(JSON.stringify(out, null, 2));
  } finally { if (!process.env.BENCH_KEEP) rmSync(root, { recursive: true, force: true }); else log(`kept ${dir}`); }
}

async function cmdCheck(jobDir: string, write: boolean) {
  const job = loadJob(jobDir), git = await mirror(job), env = await environment(job, git);
  const root = mkdtempSync(join(tmpdir(), "bj-check-"));
  try {
    const runs: Record<string, Results[]> = { base: [], fix: [] };
    let tail = "", secs = 0;
    for (const which of ["base", "fix"] as const) {
      for (let i = 0; i < 2; i++) {
        const dir = join(root, which + i);
        // Fix runs use the base's runner config too, exactly as `score` would.
        await checkout(job, git, env, job[which], dir, () => {
          if (which === "fix") {
            const prot = matchers([...PROTECT, ...(job.protect ?? [])]), allow = matchers(job.allow ?? []);
            const isP = (p: string) => prot(p) && !allow(p);
            for (const p of treeFiles(git, job.fix)) if (isP(p)) rmSync(join(dir, p), { force: true });
            const b = treeFiles(git, job.base).filter(isP); if (b.length) writeTree(git, job.base, dir, b);
          }
          overlayTests(job, git, dir);
        });
        const t0 = Date.now(), r = await runTests(job, dir);
        secs = Math.max(secs, (Date.now() - t0) / 1000);
        if (r.timedOut) throw new Error(`${which} run timed out`);
        runs[which].push(r.results); if (which === "fix") tail = r.tail;
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const [b0, b1] = runs.base, [f0, f1] = runs.fix;
    const ids = [...new Set([...b0.keys(), ...b1.keys(), ...f0.keys(), ...f1.keys()])].sort();
    // A test missing on base counts as failing there: it did not pass.
    const st = (a: Results, b: Results, id: string) => { const x = a.get(id) === true, y = b.get(id) === true; return x === y ? x : null; };
    const flaky: string[] = [], failToPass: string[] = [], passToPass: string[] = [], broken: string[] = [];
    for (const id of ids) {
      const b = st(b0, b1, id), f = st(f0, f1, id);
      if (b === null || f === null) flaky.push(id);
      else if (f && !b) failToPass.push(id);
      else if (f && b) passToPass.push(id);
      else broken.push(id);
    }
    let ok = failToPass.length > 0;
    const problems: string[] = ok ? [] : ["no test goes from failing to passing"];
    const f = join(resolve(jobDir), "job.json");
    if (write || !job.failToPass?.length) {
      if (ok) writeFileSync(f, JSON.stringify({ ...job, failToPass, passToPass }, null, 2) + "\n");
    } else {
      const F = new Set(failToPass), P = new Set(passToPass);
      const badF = job.failToPass.filter((t) => !F.has(t)), badP = (job.passToPass ?? []).filter((t) => !P.has(t));
      if (badF.length) problems.push(`failToPass not reproduced: ${badF.slice(0, 10).join(" | ")}`);
      if (badP.length) problems.push(`passToPass not reproduced: ${badP.slice(0, 10).join(" | ")}`);
      ok = problems.length === 0;
    }
    console.log(JSON.stringify({ id: job.id, ok, failToPass: failToPass.length, passToPass: passToPass.length, flaky, failOnBoth: broken.slice(0, 20), seconds: Math.round(secs), problems, ...(ok ? {} : { tail }) }, null, 2));
    if (!ok) process.exitCode = 1;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

/**
 * Runs a command (a solver agent) in the work dir with the job files, the git
 * mirror and any BENCH_HIDE paths covered by empty mounts, and package
 * downloads and GitHub turned off. Needs root on Linux.
 */
async function cmdExec(jobDir: string, workDir: string, argv: string[]) {
  if (!argv.length) die("exec needs a command after --");
  const job = loadJob(jobDir), work = resolve(workDir);
  // <jobs>/<repo>/<job>: hide the whole jobs folder, so other jobs' tasks stay unseen too.
  const hide = [resolve(jobDir, "../.."), CACHE, ...(process.env.BENCH_HIDE ?? "").split(":").filter(Boolean)].filter((p) => existsSync(p) && !(work + "/").startsWith(resolve(p) + "/"));
  if (resolve(jobDir, "../..") === "/" || hide.length < 2) die("work dir must not be inside the jobs or cache folder");
  const env: Record<string, string> = {
    ...process.env as any, ...goCaches(), PIP_NO_INDEX: "1", UV_OFFLINE: "1", npm_config_offline: "true", GOPROXY: "off", GOFLAGS: "-mod=mod", GOTOOLCHAIN: "local", CARGO_NET_OFFLINE: "true",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.file:///nonexistent/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/",
  };
  delete env.BENCH_HIDE; delete env.BENCH_JOBS_CACHE;
  const script = `n=$1; shift; for i in $(seq 1 $n); do mount -t tmpfs -o size=1m,ro tmpfs "$1" || exit 97; shift; done; exec "$@"`;
  const p = spawn("unshare", ["-m", "--propagation", "private", "bash", "-c", script, "exec", String(hide.length), ...hide.map((h) => resolve(h)), ...argv], { cwd: work, env, stdio: "inherit" });
  process.exitCode = await new Promise<number>((r) => { p.on("exit", (c) => r(c ?? 1)); p.on("error", (e) => { log(String(e)); r(127); }); });
}

/** For learning. Refuses test jobs: their change must never reach a lesson. */
async function cmdDiff(jobDir: string) {
  const job = loadJob(jobDir);
  if (job.role !== "history") die(`diff is for history jobs only; ${job.id} is a "${job.role}" job`);
  const git = await mirror(job);
  const d = sh(["git", "-C", git, "diff", "--no-ext-diff", "--ignore-submodules=all", "--no-color", job.base, job.fix, "--", ".", ...job.testFiles.map((f) => `:(top,exclude,literal)${f}`)]);
  await Bun.write(Bun.stdout, d.length > 60_000 ? d.slice(0, 60_000) + "\n[cut]\n" : d);
}

// ---------------------------------------------------------------- cost

/** Dollars per million tokens. Cache write is 1.25x input. */
type Rate = { input: number; output: number; read: number };
function rate(model: string, prompt: number): Rate | null {
  if (/haiku-5-5/.test(model)) return prompt > 100_000 ? { input: 0.5, output: 2.5, read: 0.05 } : { input: 0.1, output: 0.5, read: 0.01 };
  if (/sonnet-5-6/.test(model)) return { input: 2, output: 10, read: 0.1 };
  if (/opus-5-6/.test(model)) return { input: 4, output: 20, read: 0.2 };
  return null;
}

export function costOf(texts: Iterable<string>) {
  const seen = new Map<string, { model: string; input: number; write: number; read: number; output: number }>();
  let anon = 0;
  for (const text of texts) for (const line of text.split("\n")) {
    if (!line.includes('"usage"')) continue;
    let e: any; try { e = JSON.parse(line); } catch { continue; }
    const m = e.message, u = m?.usage;
    if (e.type !== "assistant" || !u || !m.model || m.model === "<synthetic>") continue;
    const id = m.id ?? `anon-${anon++}`;
    const n = { model: m.model, input: u.input_tokens ?? 0, write: u.cache_creation_input_tokens ?? 0, read: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 };
    const o = seen.get(id);
    // Chunks of one message repeat its usage; the output count can only grow.
    if (o) for (const k of ["input", "write", "read", "output"] as const) o[k] = Math.max(o[k], n[k]);
    else seen.set(id, n);
  }
  const models: Record<string, any> = {}; let dollars = 0; const unknown = new Set<string>();
  for (const x of seen.values()) {
    const r = rate(x.model, x.input + x.write + x.read);
    const t = (models[x.model] ??= { requests: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, dollars: 0 });
    t.requests++; t.input += x.input; t.cacheWrite += x.write; t.cacheRead += x.read; t.output += x.output;
    if (!r) { unknown.add(x.model); continue; }
    const d = (x.input * r.input + x.write * r.input * 1.25 + x.read * r.read + x.output * r.output) / 1e6;
    t.dollars += d; dollars += d;
  }
  return { dollars, models, ...(unknown.size ? { unpricedModels: [...unknown] } : {}) };
}

function cmdCost(paths: string[]) {
  const files: string[] = [];
  const add = (p: string) => { if (statSync(p).isDirectory()) for (const e of readdirSync(p)) { const c = join(p, e); if (statSync(c).isDirectory() || e.endsWith(".jsonl")) add(c); } else files.push(p); };
  paths.forEach(add);
  if (!files.length) die("no transcript files");
  const c = costOf((function* () { for (const f of new Set(files)) yield readFileSync(f, "utf8"); })());
  console.log(JSON.stringify(c, null, 2));
  if ((c as any).unpricedModels) process.exitCode = 1;
}

// ---------------------------------------------------------------- main

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    if (cmd === "check" && args[0]) await cmdCheck(args[0], args.includes("--write"));
    else if (cmd === "prepare" && args.length === 2) await cmdPrepare(args[0], args[1]);
    else if (cmd === "score" && args.length === 2) await cmdScore(args[0], args[1]);
    else if (cmd === "exec" && args[2] === "--") await cmdExec(args[0], args[1], args.slice(3));
    else if (cmd === "diff" && args.length === 1) await cmdDiff(args[0]);
    else if (cmd === "cost" && args.length) cmdCost(args);
    else die("usage: run.ts check <job> [--write] | prepare <job> <work> | score <job> <work> | exec <job> <work> -- <cmd...> | diff <job> | cost <jsonl|dir>...");
  } catch (e: any) { die(e?.message ?? String(e)); }
}
