/**
 * team-server/client.ts - A machine's side of the team
 *
 * push() and pull() never throw because a server is down or slow: local lessons
 * work without it, so they report the problem and leave everything as it was.
 */

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join as joinPath } from "node:path";
import { AUTHOR } from "../config";
import { deleteLesson, getLesson, initializeLessonTables, listLessons, saveLesson, setLessonStatus } from "../learn/lessons";
import type { Member, PushResult } from "./store";
import type { LicenceState } from "./licence";
import { cleanLesson, MAX_LESSONS_PER_PUSH, MAX_OUTCOMES_PER_REPORT, oneLine, type Outcome } from "./wire";

const TIMEOUT_MS = 3000;

export type TeamConfig = { url: string; token: string; teamId: string; team: string; memberId: string };
export type ClientOptions = { configPath?: string; name?: string; timeoutMs?: number };

export class TeamError extends Error {
  /** status 0: the server could not be reached */
  constructor(message: string, public code: string, public status = 0) {
    super(message);
  }
}

// =============================================================================
// Config
// =============================================================================

export function teamConfigPath(): string {
  return Bun.env.SMRITI_TEAM_CONFIG || joinPath(homedir(), ".config", "smriti", "team.json");
}

export function readTeamConfig(opts: ClientOptions = {}): TeamConfig | null {
  const path = opts.configPath ?? teamConfigPath();
  if (!existsSync(path)) return null;
  try {
    const c = JSON.parse(readFileSync(path, "utf8"));
    if (typeof c.url === "string" && typeof c.token === "string" && typeof c.teamId === "string") return c;
  } catch {}
  throw new TeamError(`${path} cannot be read. Delete it and join again.`, "bad_config");
}

function writeTeamConfig(path: string, config: TeamConfig): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** The server's address, refusing one that would send the token in the clear. */
export function checkUrl(text: string): string {
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new TeamError(`"${text}" is not a web address.`, "bad_url");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local))
    throw new TeamError("The address must start with https://. Plain http only works on this computer.", "insecure_url");
  if (u.username || u.password) throw new TeamError("Leave the user name and password out of the address.", "bad_url");
  return u.origin;
}

/** One request, as a member or, with `token` null, as nobody yet. */
export async function request<T>(
  c: { url: string; token: string | null }, method: string, path: string, body?: unknown, timeoutMs = TIMEOUT_MS
): Promise<T> {
  const url = checkUrl(c.url) + path;
  let res: Response, data: any;
  try {
    res = await fetch(url, {
      method,
      headers: { ...(c.token ? { Authorization: `Bearer ${c.token}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      // A redirect could carry the token somewhere else
      redirect: "error",
    });
    data = await res.json().catch((e) => {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") throw e;
      return null;
    });
  } catch {
    throw new TeamError("The team server cannot be reached. Your own lessons keep working.", "offline");
  }
  if (!res.ok) {
    const message = typeof data?.error?.message === "string" ? oneLine(data.error.message, 300) : `The team server answered with an error (${res.status}).`;
    throw new TeamError(message, String(data?.error?.code ?? "error"), res.status);
  }
  if (!data || typeof data !== "object") throw new TeamError("That address did not answer like a team server.", "bad_answer", res.status);
  return data as T;
}

// =============================================================================
// Join and leave
// =============================================================================

/**
 * Join with an invite (smi_...). Your own member token (smm_...) works too, to
 * use a second computer without taking a second seat.
 */
export async function join(url: string, token: string, opts: ClientOptions = {}): Promise<TeamConfig> {
  const path = opts.configPath ?? teamConfigPath();
  if (existsSync(path)) throw new TeamError("This computer is already in a team. Leave it first.", "already_joined");
  const origin = checkUrl(url);
  let member: Member;
  if (token.startsWith("smm_")) {
    ({ member } = await request<{ member: Member }>({ url: origin, token }, "GET", "/v1/me", undefined, opts.timeoutMs));
  } else {
    const r = await request<{ token: string; member: Member }>(
      { url: origin, token: null }, "POST", "/v1/join", { invite: token, name: opts.name ?? AUTHOR }, opts.timeoutMs);
    ({ member } = r);
    token = r.token;
  }
  const config = { url: origin, token, teamId: member.teamId, team: oneLine(member.team, 80), memberId: member.id };
  writeTeamConfig(path, config);
  return config;
}

/**
 * Leave the team and forget the token. Lessons already pulled stay. If the
 * server is down the token is forgotten here but an owner still has to remove you.
 */
export async function leave(opts: ClientOptions = {}): Promise<{ left: boolean; toldServer: boolean }> {
  const path = opts.configPath ?? teamConfigPath();
  if (!existsSync(path)) return { left: false, toldServer: false };
  let toldServer = false;
  const c = readTeamConfig(opts)!;
  try {
    await request(c, "DELETE", "/v1/me", undefined, opts.timeoutMs);
    toldServer = true;
  } catch (e) {
    // The only owner would lock the whole team out by forgetting this token
    if (e instanceof TeamError && e.code === "last_owner") throw e;
    if (e instanceof TeamError && e.status === 401) toldServer = true;
  }
  rmSync(path, { force: true });
  return { left: true, toldServer };
}

// =============================================================================
// Push and pull
// =============================================================================

/** Kept beside the lessons, not in team.json: the cursor and counts are only true for this database. */
function initializeTeamTables(db: Database): void {
  initializeLessonTables(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS smriti_team_state (
      team_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      cursor INTEGER NOT NULL DEFAULT 0
    );
    -- The same lesson can have another id at the team if the server removed something from its text
    CREATE TABLE IF NOT EXISTS smriti_team_lessons (
      team_id TEXT NOT NULL,
      local_id TEXT NOT NULL,
      server_id TEXT NOT NULL,
      pushed_hash TEXT,
      retired_by_team INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (team_id, local_id)
    );
    CREATE INDEX IF NOT EXISTS idx_smriti_team_lessons_server ON smriti_team_lessons(team_id, server_id);
  `);
}

function teamState(db: Database, teamId: string): { device_id: string; cursor: number } {
  db.prepare(`INSERT OR IGNORE INTO smriti_team_state (team_id, device_id) VALUES (?, ?)`).run(teamId, randomUUID());
  return db.prepare(`SELECT device_id, cursor FROM smriti_team_state WHERE team_id = ?`).get(teamId) as any;
}

export type PushSummary = {
  shared: number;
  waiting: number;
  rejected: { title: string; reason: string }[];
  reported: number;
  /** Set when something stopped it part way; what was already sent stays sent */
  error?: string;
  offline?: boolean;
};

function problem(e: unknown): { error: string; offline?: boolean } {
  if (!(e instanceof TeamError)) throw e;
  return { error: e.message, ...(e.code === "offline" ? { offline: true } : {}) };
}

/** Send this machine's lessons and how lessons did here. Only proven ones, unless `candidates` asks for the rest to be reviewed. */
export async function push(db: Database, opts: ClientOptions & { candidates?: boolean } = {}): Promise<PushSummary> {
  const out: PushSummary = { shared: 0, waiting: 0, rejected: [], reported: 0 };
  let c: TeamConfig | null;
  try {
    c = readTeamConfig(opts);
  } catch (e) {
    return { ...out, ...problem(e) };
  }
  if (!c) return { ...out, error: "This computer is not in a team." };
  initializeTeamTables(db);
  const { device_id: device } = teamState(db, c.teamId);
  const all = listLessons(db, { limit: 100_000 });

  const send: { localId: string; hash: string; body: object }[] = [];
  for (const l of all) {
    if (l.source === "team" || l.status === "retired" || (l.status === "candidate" && !opts.candidates)) continue;
    try {
      const { id: _, ...clean } = cleanLesson(l);
      const body = { ...clean, status: l.status };
      const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify(body)).digest("hex");
      const known = db.prepare(`SELECT pushed_hash FROM smriti_team_lessons WHERE team_id = ? AND local_id = ?`).get(c.teamId, l.id) as any;
      if (known?.pushed_hash !== hash) send.push({ localId: l.id, hash, body });
    } catch (e) {
      out.rejected.push({ title: l.title, reason: (e as Error).message });
    }
  }

  try {
    for (let i = 0; i < send.length; i += MAX_LESSONS_PER_PUSH) {
      const batch = send.slice(i, i + MAX_LESSONS_PER_PUSH);
      const { results } = await request<{ results: PushResult[] }>(c, "POST", "/v1/lessons", { lessons: batch.map((b) => b.body) }, opts.timeoutMs);
      for (const r of results ?? []) {
        const sent = batch[r.index];
        if (!sent) continue;
        if (r.state === "rejected" || !r.id) {
          out.rejected.push({ title: (sent.body as any).title, reason: oneLine(String(r.reason ?? "Not accepted."), 300) });
          continue;
        }
        if (r.state === "shared") out.shared++;
        if (r.state === "waiting") out.waiting++;
        db.prepare(
          `INSERT INTO smriti_team_lessons (team_id, local_id, server_id, pushed_hash) VALUES (?, ?, ?, ?)
           ON CONFLICT(team_id, local_id) DO UPDATE SET server_id = excluded.server_id, pushed_hash = excluded.pushed_hash`
        ).run(c.teamId, sent.localId, r.id, sent.hash);
      }
    }
  } catch (e) {
    Object.assign(out, problem(e));
    if (out.offline) return out;
  }

  // Still sent when new lessons are refused: how lessons did is worth knowing either way
  try {
    const outcomes = db.prepare(
      `SELECT t.server_id AS lessonId, SUM(l.shown) AS shown, SUM(l.helped) AS helped, SUM(l.failed) AS failed
       FROM smriti_team_lessons t JOIN smriti_lessons l ON l.id = t.local_id
       WHERE t.team_id = ? GROUP BY t.server_id HAVING SUM(l.shown + l.helped + l.failed) > 0`
    ).all(c.teamId) as Outcome[];
    for (let i = 0; i < outcomes.length; i += MAX_OUTCOMES_PER_REPORT) {
      const r = await request<{ recorded: number }>(c, "POST", "/v1/outcomes", { device, outcomes: outcomes.slice(i, i + MAX_OUTCOMES_PER_REPORT) }, opts.timeoutMs);
      out.reported += Number(r.recorded) || 0;
    }
  } catch (e) {
    const p = problem(e);
    out.error ??= p.error;
    if (p.offline) out.offline = true;
  }
  return out;
}

export type PullSummary = { received: number; retired: number; erased: number; error?: string; offline?: boolean };

/** Get what the team shared, retired or erased since last time. A lesson you retired or deleted here stays that way. */
export async function pull(db: Database, opts: ClientOptions = {}): Promise<PullSummary> {
  const out: PullSummary = { received: 0, retired: 0, erased: 0 };
  try {
    const c = readTeamConfig(opts);
    if (!c) return { ...out, error: "This computer is not in a team." };
    initializeTeamTables(db);
    let { cursor } = teamState(db, c.teamId);
    for (let more = true; more; ) {
      const r = await request<{ cursor: number; more: boolean; lessons: unknown[]; retired: unknown[]; erased?: unknown[] }>(
        c, "GET", `/v1/lessons?after=${cursor}`, undefined, opts.timeoutMs);
      if (!Number.isInteger(r.cursor) || !Array.isArray(r.lessons) || !Array.isArray(r.retired))
        throw new TeamError("The team server sent something unexpected.", "bad_answer");
      // Lessons and cursor together, so an interruption repeats a page rather than skipping it
      db.transaction(() => {
        for (const l of r.lessons) if (receive(db, c.teamId, l)) out.received++;
        for (const id of r.retired) if (typeof id === "string" && retire(db, c.teamId, id)) out.retired++;
        for (const id of r.erased ?? []) if (typeof id === "string" && drop(db, c.teamId, id)) out.erased++;
        db.prepare(`UPDATE smriti_team_state SET cursor = ? WHERE team_id = ?`).run(r.cursor, c.teamId);
      })();
      more = r.more === true && r.cursor > cursor;
      cursor = r.cursor;
    }
    return out;
  } catch (e) {
    return { ...out, ...problem(e) };
  }
}

type Link = { local_id: string; retired_by_team: number };
function linkFor(db: Database, teamId: string, serverId: string): Link | null {
  return db.prepare(`SELECT local_id, retired_by_team FROM smriti_team_lessons WHERE team_id = ? AND server_id = ?`).get(teamId, serverId) as Link | null;
}

function receive(db: Database, teamId: string, raw: unknown): boolean {
  let l;
  try {
    // The id is worked out again from the text, so a lesson cannot take another's place
    l = cleanLesson(raw);
  } catch {
    return false; // one bad lesson must not stop the rest
  }
  const serverId = (raw as any).id;
  if (typeof serverId !== "string" || !/^L[0-9a-f]{10}$/.test(serverId)) return false;
  const link = linkFor(db, teamId, serverId);
  const localId = link?.local_id ?? l.id;
  const mine = getLesson(db, localId);
  if (link && !mine) return false; // deleted here
  if (mine?.status === "retired") {
    if (!link?.retired_by_team) return false; // retired here
    setLessonStatus(db, localId, "proven"); // the team took its own retirement back
  }
  const author = oneLine(String((raw as any).author ?? ""), 60) || null;
  try {
    saveLesson(db, { ...l, id: localId, status: "proven", source: "team", author });
  } catch {
    return false;
  }
  db.prepare(
    `INSERT INTO smriti_team_lessons (team_id, local_id, server_id) VALUES (?, ?, ?)
     ON CONFLICT(team_id, local_id) DO UPDATE SET server_id = excluded.server_id, retired_by_team = 0`
  ).run(teamId, localId, serverId);
  return true;
}

/** Erased by the team: a lesson that came from it is deleted. One learned here is the person's own, so it is only retired. */
function drop(db: Database, teamId: string, serverId: string): boolean {
  const link = linkFor(db, teamId, serverId);
  const mine = link && getLesson(db, link.local_id);
  if (!mine) return false;
  if (mine.source === "team") return deleteLesson(db, mine.id);
  return mine.status !== "retired" && setLessonStatus(db, mine.id, "retired");
}

/** The id the team knows a lesson by, given the one shown on this computer. */
export function teamLessonId(db: Database, teamId: string, localId: string): string {
  initializeTeamTables(db);
  const r = db.prepare(`SELECT server_id FROM smriti_team_lessons WHERE team_id = ? AND local_id = ?`).get(teamId, localId) as any;
  return r?.server_id ?? localId;
}

function retire(db: Database, teamId: string, serverId: string): boolean {
  const link = linkFor(db, teamId, serverId);
  if (!link) return false;
  const mine = getLesson(db, link.local_id);
  if (!mine || mine.status === "retired") return false;
  setLessonStatus(db, link.local_id, "retired");
  db.prepare(`UPDATE smriti_team_lessons SET retired_by_team = 1 WHERE team_id = ? AND local_id = ?`).run(teamId, link.local_id);
  return true;
}
