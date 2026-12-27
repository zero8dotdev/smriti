/**
 * team-server/store.ts - Everything the team server knows, in one SQLite file
 *
 * Every method that touches team data takes the signed-in member and filters by
 * that member's team, so one team can never reach another's rows. Tokens are
 * kept as SHA-256 hashes only.
 */

import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes, timingSafeEqual, type KeyObject } from "node:crypto";
import type { LessonRecord } from "../learn/lessons";
import { licenceState, readLicence, type LicenceState } from "./licence";
import { cleanLesson, hasProof, LessonRejected, MAX_EVIDENCE, oneLine, type Outcome, type Redact, type SharedLesson } from "./wire";

export type Role = "owner" | "reviewer" | "member";
export const ROLES: Role[] = ["owner", "reviewer", "member"];
const RANK: Record<Role, number> = { member: 0, reviewer: 1, owner: 2 };

export type Member = { id: string; teamId: string; team: string; name: string; role: Role };
export type State = "waiting" | "shared" | "retired";

/** An error whose message is safe and useful to show to the person who made the request. */
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export type PushResult = {
  /** Position in the pushed list */
  index: number;
  /** The id the team knows it by; null if it was rejected */
  id: string | null;
  state: State | "rejected";
  reason?: string;
};

export type TeamLesson = SharedLesson & {
  state: State;
  version: number;
  pushedBy: string;
  shown: number;
  helped: number;
  failed: number;
  updatedAt: string;
};

const INVITE_DAYS = 7;
export const WEB_SESSION_DAYS = 7;
const DAY = 86_400_000;
const MAX_WAITING_PER_MEMBER = 200;
const MAX_LESSONS_PER_TEAM = 20_000;
const MAX_DEVICES_PER_MEMBER = 20;
const MAX_COUNT = 1_000_000;

const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const newId = () => randomBytes(8).toString("hex");

/** `smm_` signs a member in, `smi_` is an invite, `sms_` a web session: `<kind>_<id>_<secret>`. The id is only for lookup. */
type TokenKind = "smm" | "smi" | "sms";
function newToken(kind: TokenKind) {
  const id = newId();
  const token = `${kind}_${id}_${randomBytes(32).toString("hex")}`;
  return { id, token, hash: sha256(token) };
}

function tokenId(kind: TokenKind, token: string): string | null {
  return token.match(new RegExp(`^${kind}_([0-9a-f]{16})_[0-9a-f]{64}$`))?.[1] ?? null;
}

const NO_HASH = sha256("no such token");
/** Same work whether or not the id exists. */
function sameHash(stored: string | null | undefined, token: string): boolean {
  const ok = timingSafeEqual(Buffer.from(stored ?? NO_HASH), Buffer.from(sha256(token)));
  return ok && !!stored;
}

export type StoreOptions = { publicKey?: KeyObject | null; now?: () => number; redact?: Redact };

export class TeamStore {
  readonly db: Database;
  private key: KeyObject | null;
  private now: () => number;
  private redact?: Redact;

  constructor(path: string, opts: StoreOptions = {}) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true });
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.key = opts.publicKey ?? null;
    this.now = opts.now ?? Date.now;
    this.redact = opts.redact;
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        always_review INTEGER NOT NULL DEFAULT 1,
        licence TEXT,
        seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS members (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(id),
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'reviewer', 'member')),
        token_id TEXT UNIQUE,
        token_hash TEXT,
        joined_at TEXT NOT NULL,
        removed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_members_team ON members(team_id);
      CREATE TABLE IF NOT EXISTS invites (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(id),
        token_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        created_by TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_by TEXT,
        cancelled INTEGER NOT NULL DEFAULT 0
      );
      -- seq is the team's change number, which is also the pull cursor
      CREATE TABLE IF NOT EXISTS lessons (
        team_id TEXT NOT NULL REFERENCES teams(id),
        id TEXT NOT NULL,
        project TEXT,
        record TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('waiting', 'shared', 'retired')),
        -- once shared, a retirement has to reach the people who pulled it
        ever_shared INTEGER NOT NULL DEFAULT 0,
        pushed_by TEXT NOT NULL,
        seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (team_id, id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_lessons_seq ON lessons(team_id, seq);
      -- Erased lessons: only the id, so computers that have one drop it and it cannot be sent again
      CREATE TABLE IF NOT EXISTS erased (
        team_id TEXT NOT NULL REFERENCES teams(id),
        id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (team_id, id)
      );
      -- Sign-ins on the web page
      CREATE TABLE IF NOT EXISTS web_sessions (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        member_id TEXT NOT NULL REFERENCES members(id),
        expires_at INTEGER NOT NULL
      );
      -- Running totals as each device counts them, so sending a report twice changes nothing
      CREATE TABLE IF NOT EXISTS outcomes (
        team_id TEXT NOT NULL,
        lesson_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        shown INTEGER NOT NULL,
        helped INTEGER NOT NULL,
        failed INTEGER NOT NULL,
        PRIMARY KEY (team_id, lesson_id, device_id),
        FOREIGN KEY (team_id, lesson_id) REFERENCES lessons(team_id, id)
      );
      CREATE TABLE IF NOT EXISTS audit (
        n INTEGER PRIMARY KEY AUTOINCREMENT,
        team_id TEXT NOT NULL,
        member_id TEXT,
        action TEXT NOT NULL,
        target TEXT,
        detail TEXT,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_team ON audit(team_id, n);
    `);
  }

  close(): void {
    this.db.close();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private log(teamId: string, memberId: string | null, action: string, target?: string | null, detail?: string): void {
    this.db.prepare(`INSERT INTO audit (team_id, member_id, action, target, detail, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(teamId, memberId, action, target ?? null, detail ?? null, this.iso());
  }

  private need(m: Member, role: Role): void {
    if (RANK[m.role] < RANK[role])
      throw new ApiError(403, "not_allowed", role === "owner" ? "Only an owner can do this." : "Only a reviewer or an owner can do this.");
  }

  private nextSeq(teamId: string): number {
    return (this.db.prepare(`UPDATE teams SET seq = seq + 1 WHERE id = ? RETURNING seq`).get(teamId) as any).seq;
  }

  // ---------------------------------------------------------------------------
  // Teams, members, invites
  // ---------------------------------------------------------------------------

  /** Only reachable from the command line on the server itself. */
  createTeam(name: string, ownerName: string): { teamId: string; memberId: string; token: string } {
    const team = oneLine(name, 80);
    if (!team) throw new ApiError(400, "bad_request", "Give the team a name.");
    const teamId = newId();
    return this.db.transaction(() => {
      this.db.prepare(`INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)`).run(teamId, team, this.iso());
      const owner = this.addMember(teamId, ownerName, "owner");
      this.log(teamId, owner.memberId, "created the team", teamId);
      return { teamId, ...owner };
    }).immediate();
  }

  private addMember(teamId: string, name: string, role: Role): { memberId: string; token: string } {
    const t = newToken("smm");
    const memberId = newId();
    this.db.prepare(`INSERT INTO members (id, team_id, name, role, token_id, token_hash, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(memberId, teamId, oneLine(name, 60) || "Unnamed", role, t.id, t.hash, this.iso());
    return { memberId, token: t.token };
  }

  /** New token for someone who lost theirs; the old one stops working. Command line on the server only. */
  recoverMember(memberId: string): string {
    const t = newToken("smm");
    return this.db.transaction(() => {
      const r = this.db.prepare(
        `UPDATE members SET token_id = ?, token_hash = ? WHERE id = ? AND removed_at IS NULL RETURNING team_id`
      ).get(t.id, t.hash, memberId) as any;
      if (!r) throw new ApiError(404, "not_found", "No active member has that id.");
      this.endWebSessions(memberId);
      this.log(r.team_id, null, "replaced a member's token from the server", memberId);
      return t.token;
    }).immediate();
  }

  authenticate(token: string): Member | null {
    const id = tokenId("smm", token);
    const r = this.db.prepare(
      `SELECT m.*, t.name AS team FROM members m JOIN teams t ON t.id = m.team_id
       WHERE m.token_id = ? AND m.removed_at IS NULL`
    ).get(id ?? "") as any;
    if (!sameHash(r?.token_hash, token)) return null;
    return toMember(r);
  }

  /** Start a web session. The browser gets its own secret, so a stolen cookie is not a member token. */
  signIn(m: Member): string {
    const t = newToken("sms");
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM web_sessions WHERE expires_at <= ?`).run(this.now());
      this.db.prepare(`INSERT INTO web_sessions (id, token_hash, member_id, expires_at) VALUES (?, ?, ?, ?)`)
        .run(t.id, t.hash, m.id, this.now() + WEB_SESSION_DAYS * DAY);
    }).immediate();
    return t.token;
  }

  webMember(session: string): Member | null {
    const r = this.db.prepare(
      `SELECT m.*, t.name AS team, w.token_hash AS session_hash
       FROM web_sessions w JOIN members m ON m.id = w.member_id JOIN teams t ON t.id = m.team_id
       WHERE w.id = ? AND w.expires_at > ? AND m.removed_at IS NULL`
    ).get(tokenId("sms", session) ?? "", this.now()) as any;
    return sameHash(r?.session_hash, session) ? toMember(r) : null;
  }

  /** Only for a session webMember() has just accepted. */
  signOut(session: string): void {
    this.db.prepare(`DELETE FROM web_sessions WHERE id = ?`).run(tokenId("sms", session) ?? "");
  }

  private endWebSessions(memberId: string): void {
    this.db.prepare(`DELETE FROM web_sessions WHERE member_id = ?`).run(memberId);
  }

  private activeMembers(teamId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM members WHERE team_id = ? AND removed_at IS NULL`).get(teamId) as any).n;
  }

  licence(teamId: string): LicenceState & { used: number; canPush: boolean } {
    const { licence } = this.db.prepare(`SELECT licence FROM teams WHERE id = ?`).get(teamId) as any;
    const s = licenceState(licence, this.key, teamId, this.now());
    const used = this.activeMembers(teamId);
    // A licence for fewer people than the team has stops new invites, not work
    return { ...s, used, canPush: s.kind === "active" || s.kind === "grace" || used <= s.seats };
  }

  private needSeat(teamId: string): void {
    const s = this.licence(teamId);
    if (s.used < s.seats) return;
    throw new ApiError(402, "no_seats",
      s.kind === "expired" ? "The licence has expired. Members can still read lessons; renew it to add people."
        : s.kind === "free" ? `Teams of more than ${s.seats} people need a licence.`
        : s.kind === "invalid" ? "The licence cannot be checked. Ask an owner to look at it."
        : `All ${s.seats} seats are in use.`);
  }

  setLicence(m: Member, token: string): LicenceState {
    this.need(m, "owner");
    if (!this.key) throw new ApiError(400, "no_public_key", "This server has no licence public key. Set SMRITI_LICENCE_PUBLIC_KEY and restart it.");
    const l = readLicence(token, this.key, m.teamId);
    if (!l) throw new ApiError(400, "bad_licence", "This licence is not valid for this team.");
    this.db.transaction(() => {
      this.db.prepare(`UPDATE teams SET licence = ? WHERE id = ?`).run(token.trim(), m.teamId);
      this.log(m.teamId, m.id, "added a licence", null, `${l.seats} seats, until ${l.expires}`);
    }).immediate();
    return this.licence(m.teamId);
  }

  invite(m: Member, role: Role): { id: string; token: string; role: Role; expiresAt: string } {
    this.need(m, "owner");
    if (!ROLES.includes(role)) throw new ApiError(400, "bad_request", "The role must be owner, reviewer or member.");
    const t = newToken("smi");
    const expires = this.now() + INVITE_DAYS * DAY;
    this.db.transaction(() => {
      this.needSeat(m.teamId);
      this.db.prepare(`INSERT INTO invites (id, team_id, token_hash, role, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(t.id, m.teamId, t.hash, role, m.id, expires);
      this.log(m.teamId, m.id, "invited", t.id, role);
    }).immediate();
    return { id: t.id, token: t.token, role, expiresAt: new Date(expires).toISOString() };
  }

  join(invite: string, name: string): { token: string; member: Member } {
    return this.db.transaction(() => {
      const r = this.db.prepare(
        `SELECT * FROM invites WHERE id = ? AND used_by IS NULL AND cancelled = 0 AND expires_at > ?`
      ).get(tokenId("smi", invite) ?? "", this.now()) as any;
      // One answer for wrong, used and expired, so guesses learn nothing
      if (!sameHash(r?.token_hash, invite))
        throw new ApiError(403, "bad_invite", "This invite is not valid. It may have been used, cancelled or expired; ask for a new one.");
      this.needSeat(r.team_id);
      const { memberId, token } = this.addMember(r.team_id, name, r.role);
      this.db.prepare(`UPDATE invites SET used_by = ? WHERE id = ?`).run(memberId, r.id);
      this.log(r.team_id, memberId, "joined", r.id, r.role);
      return { token, member: this.authenticate(token)! };
    }).immediate();
  }

  members(m: Member) {
    const members = this.db.prepare(
      `SELECT id, name, role, joined_at AS joinedAt FROM members WHERE team_id = ? AND removed_at IS NULL ORDER BY joined_at, rowid`
    ).all(m.teamId) as { id: string; name: string; role: Role; joinedAt: string }[];
    const invites = m.role !== "owner" ? [] : this.db.prepare(
      `SELECT id, role, expires_at FROM invites WHERE team_id = ? AND used_by IS NULL AND cancelled = 0 AND expires_at > ? ORDER BY expires_at`
    ).all(m.teamId, this.now()).map((r: any) => ({ id: r.id as string, role: r.role as Role, expiresAt: new Date(r.expires_at).toISOString() }));
    return { members, invites, licence: this.licence(m.teamId) };
  }

  /** Remove a member, or leave when it is yourself. Their token stops working at once. */
  removeMember(m: Member, id: string): void {
    if (id !== m.id) this.need(m, "owner");
    this.db.transaction(() => {
      const r = this.memberToChange(m, id);
      if (r.role === "owner") this.needAnotherOwner(m.teamId);
      this.db.prepare(`UPDATE members SET removed_at = ?, token_id = NULL, token_hash = NULL WHERE id = ?`).run(this.iso(), id);
      this.endWebSessions(id);
      this.cancelInvitesFrom(m.teamId, id);
      this.log(m.teamId, m.id, id === m.id ? "left" : "removed", id, r.name);
    }).immediate();
  }

  setRole(m: Member, id: string, role: Role): void {
    this.need(m, "owner");
    if (!ROLES.includes(role)) throw new ApiError(400, "bad_request", "The role must be owner, reviewer or member.");
    this.db.transaction(() => {
      const r = this.memberToChange(m, id);
      if (r.role === role) return;
      if (r.role === "owner") {
        this.needAnotherOwner(m.teamId);
        this.cancelInvitesFrom(m.teamId, id);
      }
      this.db.prepare(`UPDATE members SET role = ? WHERE id = ?`).run(role, id);
      this.log(m.teamId, m.id, "changed a role", id, `${r.name}: ${r.role} to ${role}`);
    }).immediate();
  }

  private memberToChange(m: Member, id: string): { name: string; role: Role } {
    const r = this.db.prepare(`SELECT name, role FROM members WHERE id = ? AND team_id = ? AND removed_at IS NULL`).get(id, m.teamId) as any;
    if (!r) throw new ApiError(404, "not_found", "No such member.");
    return r;
  }

  private needAnotherOwner(teamId: string): void {
    const { n } = this.db.prepare(`SELECT COUNT(*) AS n FROM members WHERE team_id = ? AND role = 'owner' AND removed_at IS NULL`).get(teamId) as any;
    if (n <= 1) throw new ApiError(409, "last_owner", "The team needs at least one owner. Make someone else an owner first.");
  }

  /** Someone who stops being an owner could otherwise get back in with an invite they kept. */
  private cancelInvitesFrom(teamId: string, memberId: string): void {
    this.db.prepare(`UPDATE invites SET cancelled = 1 WHERE team_id = ? AND created_by = ? AND used_by IS NULL`).run(teamId, memberId);
  }

  cancelInvite(m: Member, id: string): void {
    this.need(m, "owner");
    this.db.transaction(() => {
      const n = this.db.prepare(`UPDATE invites SET cancelled = 1 WHERE id = ? AND team_id = ? AND used_by IS NULL AND cancelled = 0`).run(id, m.teamId).changes;
      if (!n) throw new ApiError(404, "not_found", "No such invite.");
      this.log(m.teamId, m.id, "cancelled an invite", id);
    }).immediate();
  }

  settings(m: Member): { alwaysReview: boolean } {
    return { alwaysReview: !!(this.db.prepare(`SELECT always_review FROM teams WHERE id = ?`).get(m.teamId) as any).always_review };
  }

  setAlwaysReview(m: Member, on: boolean): void {
    this.need(m, "owner");
    this.db.transaction(() => {
      this.db.prepare(`UPDATE teams SET always_review = ? WHERE id = ?`).run(on ? 1 : 0, m.teamId);
      this.log(m.teamId, m.id, on ? "turned on review for every lesson" : "turned off review for every lesson");
    }).immediate();
  }

  // ---------------------------------------------------------------------------
  // Lessons
  // ---------------------------------------------------------------------------

  push(m: Member, lessons: unknown[]): PushResult[] {
    return this.db.transaction(() => {
      if (!this.licence(m.teamId).canPush)
        throw new ApiError(402, "licence_expired", "The licence has expired, so new lessons cannot be added. Everyone can still read what is there.");
      return lessons.map((raw, index): PushResult => {
        try {
          return { index, ...this.pushOne(m, raw) };
        } catch (e) {
          if (e instanceof LessonRejected) return { index, id: null, state: "rejected", reason: e.message };
          throw e;
        }
      });
    }).immediate();
  }

  private pushOne(m: Member, raw: unknown): Omit<PushResult, "index"> {
    const l = cleanLesson(raw, this.redact);
    const status = (raw as any).status;
    if (status === "retired") throw new LessonRejected("Retired lessons are not shared.");
    const proven = status === "proven" && hasProof(l.evidence);
    // What reaches every session or every project does the most harm if wrong, so a person always reads it
    const ready = proven && !l.always && l.project !== null && !this.settings(m).alwaysReview;
    if (this.db.prepare(`SELECT 1 FROM erased WHERE team_id = ? AND id = ?`).get(m.teamId, l.id))
      throw new LessonRejected("The team erased this lesson.");
    const old = this.db.prepare(`SELECT * FROM lessons WHERE team_id = ? AND id = ?`).get(m.teamId, l.id) as any;

    if (!old) {
      const { n, waiting } = this.db.prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(state = 'waiting' AND pushed_by = ?), 0) AS waiting FROM lessons WHERE team_id = ?`
      ).get(m.id, m.teamId) as any;
      if (n >= MAX_LESSONS_PER_TEAM) throw new LessonRejected("The team has too many lessons.");
      if (!ready && waiting >= MAX_WAITING_PER_MEMBER) throw new LessonRejected("Too many of your lessons are waiting for review.");
      const state: State = ready ? "shared" : "waiting";
      this.db.prepare(
        `INSERT INTO lessons (team_id, id, project, record, state, ever_shared, pushed_by, seq, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(m.teamId, l.id, l.project, JSON.stringify(l), state, ready ? 1 : 0, m.id, this.nextSeq(m.teamId), this.iso());
      this.log(m.teamId, m.id, ready ? "shared a lesson" : "sent a lesson for review", l.id);
      return { id: l.id, state };
    }

    // Already here. Ids ignore case and spacing and leave out the title, so the text may
    // differ (grep -v is not grep -V): the reviewed wording stays, and only an identical
    // lesson adds proof.
    const was = JSON.parse(old.record) as SharedLesson;
    const same = was.title === l.title && was.trigger === l.trigger && was.lesson === l.lesson && was.always === l.always;
    if (old.state === "retired" || !same) {
      return { id: l.id, state: old.state, ...(same ? {} : { reason: "The team already has this lesson in slightly different words." }) };
    }
    // Proof has to be kept, so when it is what tips the balance it goes first
    const nowProven = old.state === "waiting" && ready;
    const state: State = nowProven ? "shared" : old.state;
    const evidence: SharedLesson["evidence"] = [];
    for (const e of nowProven ? [...l.evidence, ...was.evidence] : [...was.evidence, ...l.evidence])
      if (evidence.length < MAX_EVIDENCE && !evidence.some((x) => x.sessionId === e.sessionId && x.failedCommand === e.failedCommand)) evidence.push(e);
    if (evidence.length > was.evidence.length || state !== old.state) {
      this.saveState(m.teamId, l.id, state, { ...was, evidence });
      if (state !== old.state) this.log(m.teamId, m.id, "shared a lesson", l.id, "proof arrived");
    }
    return { id: l.id, state };
  }

  private saveState(teamId: string, id: string, state: State, record: SharedLesson): void {
    this.db.prepare(
      `UPDATE lessons SET state = ?, record = ?, ever_shared = MAX(ever_shared, ?), seq = ?, updated_at = ? WHERE team_id = ? AND id = ?`
    ).run(state, JSON.stringify(record), state === "shared" ? 1 : 0, this.nextSeq(teamId), this.iso(), teamId, id);
  }

  /** `version` is what the reviewer was looking at; a lesson that changed since is refused. */
  review(m: Member, id: string, to: "shared" | "retired", version?: number): void {
    this.need(m, "reviewer");
    this.db.transaction(() => {
      const r = this.db.prepare(`SELECT * FROM lessons WHERE team_id = ? AND id = ?`).get(m.teamId, id) as any;
      if (!r) throw new ApiError(404, "not_found", "No such lesson.");
      if (r.state === to) return;
      if (version !== undefined && version !== r.seq)
        throw new ApiError(409, "changed", "This lesson changed while you were looking at it. Read it again first.");
      this.saveState(m.teamId, id, to, JSON.parse(r.record));
      this.log(m.teamId, m.id, to === "shared" ? "approved a lesson" : r.state === "waiting" ? "turned down a lesson" : "retired a lesson", id);
    }).immediate();
  }

  /** Delete a lesson for good: its text, its evidence and its results. Only the id is kept. */
  erase(m: Member, id: string): void {
    this.need(m, "reviewer");
    this.db.transaction(() => {
      // Erasing again is allowed, to finish a clean-up that did not complete
      if (this.db.prepare(`SELECT 1 FROM erased WHERE team_id = ? AND id = ?`).get(m.teamId, id)) return;
      this.db.prepare(`DELETE FROM outcomes WHERE team_id = ? AND lesson_id = ?`).run(m.teamId, id);
      if (!this.db.prepare(`DELETE FROM lessons WHERE team_id = ? AND id = ?`).run(m.teamId, id).changes)
        throw new ApiError(404, "not_found", "No such lesson.");
      this.db.prepare(`INSERT INTO erased (team_id, id, seq) VALUES (?, ?, ?)`).run(m.teamId, id, this.nextSeq(m.teamId));
      this.log(m.teamId, m.id, "erased a lesson", id);
    }).immediate();
    // secure_delete blanks the deleted rows; this also clears older copies from the
    // file's spare space and from the write-ahead log beside it
    let clean = false;
    try {
      this.db.exec("VACUUM");
      clean = (this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as any).busy === 0;
    } catch (e) {
      console.error("Team server could not clean its file:", (e as Error).message);
    }
    if (!clean) throw new ApiError(503, "not_clean", `The lesson is erased, but the server's file may still hold an old copy. To finish, run: smriti team erase ${id}`);
  }

  /** One lesson, for the page that asks whether to erase it. */
  lesson(m: Member, id: string): TeamLesson {
    this.need(m, "reviewer");
    const r = this.db.prepare(`${LESSON_ROWS} WHERE l.team_id = ? AND l.id = ?`).get(m.teamId, id);
    if (!r) throw new ApiError(404, "not_found", "No such lesson.");
    return toLesson(r);
  }

  /** Lessons shared, retired or erased since the cursor. The last two travel as ids alone. */
  changes(m: Member, after: number, limit = 200) {
    const { seq } = this.db.prepare(`SELECT seq FROM teams WHERE id = ?`).get(m.teamId) as any;
    // Ahead of us: the server was restored from an older copy, so start again
    if (after > seq) after = 0;
    const rows = this.db.prepare(
      `${LESSON_ROWS} WHERE l.team_id = ? AND l.seq > ? AND (l.state = 'shared' OR (l.state = 'retired' AND l.ever_shared = 1))
       ORDER BY l.seq LIMIT ?`
    ).all(m.teamId, after, limit + 1).map(toLesson);
    const gone = this.db.prepare(`SELECT id, seq FROM erased WHERE team_id = ? AND seq > ? ORDER BY seq LIMIT ?`)
      .all(m.teamId, after, limit + 1) as { id: string; seq: number }[];
    // Both lists share one numbering, so the page ends at the limit-th change of either kind
    const seqs = [...rows.map((l) => l.version), ...gone.map((g) => g.seq)].sort((a, b) => a - b);
    const more = seqs.length > limit;
    const cursor = more ? seqs[limit - 1]! : seq as number;
    const page = rows.filter((l) => l.version <= cursor);
    return {
      cursor,
      more,
      lessons: page.filter((l) => l.state === "shared").map(toRecord),
      retired: page.filter((l) => l.state === "retired").map((l) => l.id),
      erased: gone.filter((g) => g.seq <= cursor).map((g) => g.id),
    };
  }

  lessons(m: Member, state: State, limit = 100): TeamLesson[] {
    if (state === "waiting") this.need(m, "reviewer");
    return this.db.prepare(
      `${LESSON_ROWS} WHERE l.team_id = ? AND l.state = ? ORDER BY ${state === "waiting" ? "l.seq" : "shown DESC, l.seq DESC"} LIMIT ?`
    ).all(m.teamId, state, limit).map(toLesson);
  }

  // ---------------------------------------------------------------------------
  // Outcomes, stats, audit
  // ---------------------------------------------------------------------------

  /** Counts are running totals for the device. The larger number wins, so repeats and late arrivals are harmless. */
  report(m: Member, device: unknown, outcomes: unknown[]): { recorded: number } {
    if (typeof device !== "string" || !/^[0-9a-f-]{16,64}$/.test(device))
      throw new ApiError(400, "bad_request", "The device id is missing or malformed.");
    const count = (v: unknown) => {
      if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > MAX_COUNT) throw new ApiError(400, "bad_request", "Counts must be whole numbers.");
      return v as number;
    };
    return this.db.transaction(() => {
      const { n, known } = this.db.prepare(
        `SELECT COUNT(DISTINCT device_id) AS n, COALESCE(MAX(device_id = ?), 0) AS known FROM outcomes WHERE team_id = ? AND member_id = ?`
      ).get(device, m.teamId, m.id) as any;
      if (!known && n >= MAX_DEVICES_PER_MEMBER) throw new ApiError(400, "too_many_devices", "Too many devices report for this member.");
      let recorded = 0;
      for (const raw of outcomes) {
        const o = raw as Outcome;
        if (!o || typeof o.lessonId !== "string") throw new ApiError(400, "bad_request", "Each outcome needs a lesson id.");
        const [shown, helped, failed] = [count(o.shown), count(o.helped), count(o.failed)];
        recorded += this.db.prepare(
          `INSERT INTO outcomes (team_id, lesson_id, device_id, member_id, shown, helped, failed)
           SELECT team_id, id, ?, ?, ?, ?, ? FROM lessons WHERE team_id = ? AND id = ?
           ON CONFLICT(team_id, lesson_id, device_id) DO UPDATE SET member_id = excluded.member_id,
             shown = MAX(shown, excluded.shown), helped = MAX(helped, excluded.helped), failed = MAX(failed, excluded.failed)`
        ).run(device, m.id, shown, helped, failed, m.teamId, o.lessonId).changes;
      }
      return { recorded };
    }).immediate();
  }

  stats(m: Member) {
    const lessons = { waiting: 0, shared: 0, retired: 0 };
    for (const r of this.db.prepare(`SELECT state, COUNT(*) AS n FROM lessons WHERE team_id = ? GROUP BY state`).all(m.teamId) as any[])
      lessons[r.state as State] = r.n;
    const sums = `COALESCE(SUM(o.shown), 0) AS shown, COALESCE(SUM(o.helped), 0) AS helped, COALESCE(SUM(o.failed), 0) AS failed`;
    type Sums = { shown: number; helped: number; failed: number };
    const totals = this.db.prepare(`SELECT ${sums} FROM outcomes o WHERE o.team_id = ?`).get(m.teamId) as Sums;
    const projects = this.db.prepare(
      `SELECT l.project, COUNT(DISTINCT CASE WHEN l.state = 'shared' THEN l.id END) AS lessons, ${sums}
       FROM lessons l LEFT JOIN outcomes o ON o.team_id = l.team_id AND o.lesson_id = l.id
       WHERE l.team_id = ? GROUP BY l.project ORDER BY shown DESC, l.project LIMIT 200`
    ).all(m.teamId) as (Sums & { project: string | null; lessons: number })[];
    // Who got what is for the people who run the team, plus your own row
    const members = this.db.prepare(
      `SELECT m.id, m.name, (SELECT COUNT(*) FROM lessons l WHERE l.team_id = m.team_id AND l.pushed_by = m.id) AS lessons, ${sums}
       FROM members m LEFT JOIN outcomes o ON o.team_id = m.team_id AND o.member_id = m.id
       WHERE m.team_id = ? AND (? OR m.id = ?) GROUP BY m.id ORDER BY m.joined_at, m.rowid`
    ).all(m.teamId, RANK[m.role] >= RANK.reviewer ? 1 : 0, m.id) as (Sums & { id: string; name: string; lessons: number })[];
    return { lessons, ...totals, projects, members };
  }

  audit(m: Member, before = Number.MAX_SAFE_INTEGER, limit = 100) {
    this.need(m, "reviewer");
    return this.db.prepare(
      `SELECT a.n, a.at, a.action, a.target, a.detail, COALESCE(p.name, 'Server') AS who
       FROM audit a LEFT JOIN members p ON p.id = a.member_id AND p.team_id = a.team_id
       WHERE a.team_id = ? AND a.n < ? ORDER BY a.n DESC LIMIT ?`
    ).all(m.teamId, before, limit) as { n: number; at: string; action: string; target: string | null; detail: string | null; who: string }[];
  }
}

const LESSON_ROWS = `
  SELECT l.*, p.name AS pusher,
    (SELECT COALESCE(SUM(shown), 0) FROM outcomes o WHERE o.team_id = l.team_id AND o.lesson_id = l.id) AS shown,
    (SELECT COALESCE(SUM(helped), 0) FROM outcomes o WHERE o.team_id = l.team_id AND o.lesson_id = l.id) AS helped,
    (SELECT COALESCE(SUM(failed), 0) FROM outcomes o WHERE o.team_id = l.team_id AND o.lesson_id = l.id) AS failed
  FROM lessons l JOIN members p ON p.id = l.pushed_by AND p.team_id = l.team_id`;

function toMember(r: any): Member {
  return { id: r.id, teamId: r.team_id, team: r.team, name: r.name, role: r.role };
}

function toLesson(r: any): TeamLesson {
  return {
    ...(JSON.parse(r.record) as SharedLesson),
    state: r.state, version: r.seq, pushedBy: r.pusher, shown: r.shown, helped: r.helped, failed: r.failed, updatedAt: r.updated_at,
  };
}

/** A shared lesson has been proven or approved, which is what "proven" means to whoever pulls it. */
function toRecord({ state, version, pushedBy, ...l }: TeamLesson): LessonRecord {
  return { ...l, status: "proven", author: pushedBy, source: "team" };
}
