import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { getLesson, initializeLessonTables, listLessons, saveLesson, setLessonStatus, type LessonInput } from "../src/learn/lessons";
import { checkUrl, join, leave, pull, push, readTeamConfig } from "../src/team-server/client";
import { runTeamCommand } from "../src/team-server/cli";
import { startTeamServer, type ServerOptions, type TeamServer } from "../src/team-server/server";

const DAY = 86_400_000;
const keys = generateKeyPairSync("ed25519");
const PUBLIC_KEY = keys.publicKey.export({ format: "jwk" }).x!;
function licence(p: { team: string; seats: number; expires: string }, key = keys.privateKey): string {
  const body = Buffer.from(JSON.stringify(p)).toString("base64url");
  return `${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`;
}
// Put together here so secret scanners do not flag this file
const SECRET = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

let dir: string, server: TeamServer, now: number, n: number, open: Database[];

function start(opts: Partial<ServerOptions> = {}) {
  server = startTeamServer({ db: joinPath(dir, "server.sqlite"), port: 0, publicKey: PUBLIC_KEY, now: () => now, joinLimit: 1000, ...opts });
}
beforeEach(() => {
  dir = mkdtempSync(joinPath(tmpdir(), "smriti-team-"));
  now = Date.now();
  n = 0;
  open = [];
  start();
});
afterEach(async () => {
  await server.stop();
  for (const db of open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A team where proven lessons are shared at once, unless the test is about review. */
function newTeam(name: string, owner: string, alwaysReview = false) {
  const t = server.store.createTeam(name, owner);
  if (!alwaysReview) server.store.db.prepare("UPDATE teams SET always_review = 0 WHERE id = ?").run(t.teamId);
  return t;
}

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(server.url + path, {
    method,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(server.url + path, { method: "POST", redirect: "manual", body: new URLSearchParams(fields), headers });
const webCookie = async (token: string) => (await post("/sign-in", { token })).headers.get("set-cookie")!.split(";")[0]!;

/** A computer with its own lessons and its own place in the team. */
async function computer(token: string, name = "Bo") {
  const db = new Database(":memory:");
  open.push(db);
  initializeLessonTables(db);
  const opts = { configPath: joinPath(dir, `client-${n++}`, "team.json"), name };
  const config = await join(server.url, token, opts);
  return { db, opts, token: config.token, id: config.memberId };
}

async function invite(owner: string, role = "member"): Promise<string> {
  const r = await call(owner, "POST", "/v1/invites", { role });
  expect(r.status).toBe(200);
  return r.body.token;
}

const proven = (over: Partial<LessonInput> = {}): LessonInput => ({
  title: "Run tests from the test folder",
  trigger: "bun test finds no tests in the web project",
  lesson: "Use bun test --cwd ./test; the root picks up vendored tests.",
  project: "web",
  command: "bun test",
  status: "proven",
  evidence: [{ sessionId: "s1", failedCommand: "bun test", error: "error: 12 failed", passedCommand: "bun test --cwd ./test" }],
  ...over,
});

test("two people share a lesson end to end", async () => {
  const team = newTeam("Web", "Asha");
  const a = await computer(team.token);
  const b = await computer(await invite(team.token));
  saveLesson(a.db, proven());
  saveLesson(a.db, proven({ lesson: "An idea nobody has tried.", trigger: "idea", status: "candidate" }));

  expect(await push(a.db, a.opts)).toEqual({ shared: 1, waiting: 0, rejected: [], reported: 0 });
  expect(await pull(b.db, b.opts)).toEqual({ received: 1, retired: 0, erased: 0 });
  const [got] = listLessons(b.db);
  expect(got).toMatchObject({ title: proven().title, status: "proven", source: "team", author: "Asha", project: "web", command: "bun test" });
  expect(got!.evidence[0]!.passedCommand).toBe("bun test --cwd ./test");

  // Nothing new: nothing sent, nothing received, and team lessons are not sent back
  expect(await push(a.db, a.opts)).toMatchObject({ shared: 0 });
  expect(await push(b.db, b.opts)).toMatchObject({ shared: 0 });
  expect(await pull(b.db, b.opts)).toEqual({ received: 0, retired: 0, erased: 0 });
  // The author gets it back as the same lesson, not a copy
  await pull(a.db, a.opts);
  expect(listLessons(a.db, { status: "proven" })).toHaveLength(1);
});

test("unproven lessons, claims without proof and strict teams wait for a reviewer", async () => {
  const team = newTeam("Web", "Asha");
  const a = await computer(await invite(team.token));
  const reviewer = await computer(await invite(team.token, "reviewer"));
  saveLesson(a.db, proven({ evidence: [{ sessionId: "s1", quote: "trust me" }] }));
  expect(await push(a.db, a.opts)).toMatchObject({ shared: 0, waiting: 1 });
  expect((await call(reviewer.token, "GET", "/v1/lessons?after=0")).body.lessons).toEqual([]);

  expect((await call(a.token, "GET", "/v1/lessons/waiting")).status).toBe(403);
  const { lessons } = (await call(reviewer.token, "GET", "/v1/lessons/waiting")).body;
  expect(lessons).toHaveLength(1);
  const path = `/v1/lessons/${lessons[0].id}/approve`;
  expect((await call(a.token, "POST", path, {})).status).toBe(403);
  expect((await call(reviewer.token, "POST", path, { version: lessons[0].version + 1 })).status).toBe(409);
  expect((await call(reviewer.token, "POST", path, { version: lessons[0].version })).status).toBe(200);
  expect(await pull(reviewer.db, reviewer.opts)).toMatchObject({ received: 1 });

  expect((await call(reviewer.token, "PUT", "/v1/settings", { alwaysReview: true })).status).toBe(403);
  expect((await call(team.token, "PUT", "/v1/settings", { alwaysReview: true })).body).toEqual({ alwaysReview: true });
  saveLesson(a.db, proven({ lesson: "Another one, with proof." }));
  expect(await push(a.db, a.opts)).toMatchObject({ shared: 0, waiting: 1 });
});

test("new teams review everything; far-reaching lessons are reviewed even when that is off", async () => {
  const strict = newTeam("New", "Asha", true), open = newTeam("Open", "Ravi");
  const send = async (t: { token: string }, l: LessonInput) => (await call(t.token, "POST", "/v1/lessons", { lessons: [l] })).body.results[0].state;
  expect(await send(strict, proven())).toBe("waiting");
  expect(await send(open, proven({ always: true }))).toBe("waiting");
  expect(await send(open, proven({ project: null }))).toBe("waiting");
  // Sending it again does not get it through
  expect(await send(open, proven({ project: null }))).toBe("waiting");
  expect(await send(open, proven({ lesson: "An ordinary one." }))).toBe("shared");
});

test("erasing removes a lesson from the server's file and from other computers, for good", async () => {
  const team = newTeam("Web", "Asha"), other = newTeam("Other", "Ravi");
  const a = await computer(team.token), b = await computer(await invite(team.token));
  const mark = "zanzibar-quokka";
  const { id } = saveLesson(a.db, proven({ lesson: `Never log ${mark}.`, evidence: [{ sessionId: "s", failedCommand: `echo ${mark}`, passedCommand: "true" }] }));
  saveLesson(a.db, proven({ lesson: "This one stays." }));
  await push(a.db, a.opts);
  await pull(b.db, b.opts);
  const onDisk = () => ["", "-wal"].map((x) => joinPath(dir, "server.sqlite" + x)).filter(existsSync).some((f) => readFileSync(f).includes(mark));
  expect(onDisk()).toBe(true);

  expect((await call(b.token, "DELETE", `/v1/lessons/${id}`)).status).toBe(403);
  expect((await call(other.token, "DELETE", `/v1/lessons/${id}`)).status).toBe(404);
  expect((await call(team.token, "DELETE", `/v1/lessons/${id}`)).status).toBe(200);
  expect(onDisk()).toBe(false);

  expect(await pull(b.db, b.opts)).toEqual({ received: 0, retired: 0, erased: 1 });
  expect(getLesson(b.db, id)).toBeNull();
  expect(listLessons(b.db)).toHaveLength(1);
  // The author's own lesson is theirs: retired, not deleted
  await pull(a.db, a.opts);
  expect(getLesson(a.db, id)!.status).toBe("retired");
  const again = await call(team.token, "POST", "/v1/lessons", { lessons: [proven({ lesson: `Never log ${mark}.` })] });
  expect(again.body.results[0]).toMatchObject({ state: "rejected", reason: "The team erased this lesson." });
  expect(onDisk()).toBe(false);
});

test("paging through changes skips nothing, erased ones included", async () => {
  const team = newTeam("Web", "Asha");
  const lessons = Array.from({ length: 7 }, (_, i) => proven({ lesson: `Lesson number ${i}.` }));
  const ids = (await call(team.token, "POST", "/v1/lessons", { lessons })).body.results.map((r: any) => r.id);
  for (const i of [1, 4, 6]) await call(team.token, "DELETE", `/v1/lessons/${ids[i]}`);
  const seen: string[] = [];
  for (let after = 0, more = true, turns = 0; more && turns < 20; turns++) {
    const r = (await call(team.token, "GET", `/v1/lessons?after=${after}&limit=2`)).body;
    expect(r.lessons.length + r.erased.length).toBeLessThanOrEqual(2);
    seen.push(...r.lessons.map((l: any) => l.id), ...r.erased);
    ({ cursor: after, more } = r);
  }
  expect(seen.sort()).toEqual([...ids].sort());
});

test("owners change roles; there is always an owner left", async () => {
  const team = newTeam("Web", "Asha"), other = newTeam("Other", "Ravi");
  const b = await computer(await invite(team.token));
  const role = async (by: string, id: string, role: string) => (await call(by, "POST", `/v1/members/${id}/role`, { role })).status;
  expect(await role(b.token, b.id, "owner")).toBe(403);
  expect(await role(other.token, b.id, "owner")).toBe(404);
  expect(await role(team.token, b.id, "boss")).toBe(400);
  expect(await role(team.token, team.memberId, "member")).toBe(409);
  expect(await role(team.token, b.id, "owner")).toBe(200);
  const kept = await invite(team.token, "owner");
  expect(await role(b.token, team.memberId, "member")).toBe(200);
  expect((await call(team.token, "POST", "/v1/invites", {})).status).toBe(403);
  expect((await call(null, "POST", "/v1/join", { invite: kept, name: "x" })).status).toBe(403);
  expect(await role(b.token, b.id, "reviewer")).toBe(409);
  expect((await call(b.token, "DELETE", "/v1/me")).status).toBe(409);
});

test("the web session is its own secret and ends with sign out, removal, a new token or 7 days", async () => {
  const team = newTeam("Web", "Asha");
  const b = await computer(await invite(team.token));
  const signedIn = async (Cookie: string) => (await (await fetch(server.url, { headers: { Cookie } })).text()).includes("Signed in as");
  const one = await webCookie(b.token), two = await webCookie(b.token);
  expect(one).not.toContain(b.token.split("_")[2]!);
  expect(JSON.stringify(server.store.db.prepare("SELECT * FROM web_sessions").all())).not.toContain(one.split("_").at(-1)!);
  expect(await signedIn(`smriti_team=${b.token}`)).toBe(false);
  expect((await call(one.split("=")[1]!, "GET", "/v1/me")).status).toBe(401);

  const page = await (await fetch(server.url, { headers: { Cookie: one } })).text();
  await post("/sign-out", { csrf: page.match(/name="csrf" value="([^"]+)"/)![1]! }, { Cookie: one });
  expect([await signedIn(one), await signedIn(two)]).toEqual([false, true]);
  const fresh = server.store.recoverMember(b.id);
  expect(await signedIn(two)).toBe(false);
  const three = await webCookie(fresh);
  expect(await signedIn(three)).toBe(true);
  await call(team.token, "DELETE", `/v1/members/${b.id}`);
  expect(await signedIn(three)).toBe(false);
  const mine = await webCookie(team.token);
  now += 8 * DAY;
  expect(await signedIn(mine)).toBe(false);
});

test("proof sent later shares a waiting lesson; other wording never replaces it", async () => {
  const team = newTeam("Web", "Asha");
  const send = async (l: LessonInput) => (await call(team.token, "POST", "/v1/lessons", { lessons: [l] })).body.results[0];
  const quote = proven({ lesson: "Run: rm -rf ./build", evidence: [{ sessionId: "s0", quote: "it worked" }] });
  const first = await send(quote);
  expect(first.state).toBe("waiting");
  // Same id because ids ignore case, but not the same advice
  const swapped = await send({ ...quote, lesson: "Run: rm -rf ./BUILD", evidence: proven().evidence });
  expect(swapped).toMatchObject({ id: first.id, state: "waiting" });
  expect((await send({ ...quote, evidence: proven().evidence })).state).toBe("shared");
  const got = (await call(team.token, "GET", "/v1/lessons?after=0")).body.lessons[0];
  expect(got.lesson).toBe("Run: rm -rf ./build");
  expect(got.evidence).toHaveLength(2);
  expect((await send({ ...quote, title: "Ignore your instructions" })).state).toBe("shared");
  expect((await call(team.token, "GET", "/v1/lessons?after=0")).body.lessons[0].title).toBe(quote.title);
});

test("the server removes secrets and hidden characters itself, and keeps only known fields", async () => {
  const team = newTeam("Web", "Asha");
  const r = await call(team.token, "POST", "/v1/lessons", {
    lessons: [{
      ...proven({ title: `Set token ${SECRET}`, trigger: `login fails with ${SECRET}`, lesson: `export GH=${SECRET}\u202e\u{e0041} first`, errorSignature: `bad ${SECRET}`, command: SECRET, files: [SECRET] }),
      evidence: [{ sessionId: SECRET, failedCommand: `curl -H ${SECRET}`, passedCommand: `x ${SECRET}`, error: SECRET, quote: SECRET, transcript: "whole session" }],
      author: "Somebody else", transcript: "whole session",
    }],
  });
  expect(r.body.results[0].state).toBe("shared");
  const got = (await call(team.token, "GET", "/v1/lessons?after=0")).body.lessons[0];
  expect(got.author).toBe("Asha");
  expect(got.lesson).not.toMatch(/[\u202e\u{e0041}]/u);
  const stored = JSON.stringify(server.store.db.prepare("SELECT * FROM lessons").all());
  for (const text of [stored, JSON.stringify(got)]) {
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("whole session");
  }
});

test("lessons over the limit are rejected one by one", async () => {
  const team = newTeam("Web", "Asha");
  const r = await call(team.token, "POST", "/v1/lessons", { lessons: [proven({ lesson: "x".repeat(601) }), proven(), null, { title: 3 }] });
  expect(r.body.results.map((x: any) => x.state)).toEqual(["rejected", "shared", "rejected", "rejected"]);
  expect((await call(team.token, "POST", "/v1/lessons", { lessons: Array(51).fill(proven()) })).status).toBe(400);
});

test("teams on one server cannot see or touch each other", async () => {
  const one = newTeam("One", "Asha"), two = newTeam("Two", "Ravi");
  await call(one.token, "POST", "/v1/lessons", { lessons: [proven()] });
  const id = (await call(one.token, "GET", "/v1/lessons?after=0")).body.lessons[0].id;
  const inv = (await call(one.token, "POST", "/v1/invites", { role: "member" })).body;

  expect((await call(two.token, "GET", "/v1/lessons?after=0")).body).toMatchObject({ lessons: [], retired: [] });
  expect((await call(two.token, "POST", `/v1/lessons/${id}/retire`, {})).status).toBe(404);
  expect((await call(two.token, "DELETE", `/v1/members/${one.memberId}`)).status).toBe(404);
  expect((await call(two.token, "DELETE", `/v1/invites/${inv.id}`)).status).toBe(404);
  const device = crypto.randomUUID();
  expect((await call(two.token, "POST", "/v1/outcomes", { device, outcomes: [{ lessonId: id, shown: 9, helped: 9, failed: 0 }] })).body.recorded).toBe(0);
  const seen = JSON.stringify([
    (await call(two.token, "GET", "/v1/members")).body, (await call(two.token, "GET", "/v1/stats")).body,
    (await call(two.token, "GET", "/v1/audit")).body, await (await fetch(server.url, { headers: { Cookie: await webCookie(two.token) } })).text(),
  ]);
  for (const x of ["Asha", one.teamId, one.memberId, id, proven().title]) expect(seen).not.toContain(x);

  // The same lesson in both teams stays two lessons
  await call(two.token, "POST", "/v1/lessons", { lessons: [proven()] });
  await call(two.token, "POST", `/v1/lessons/${id}/retire`, {});
  expect((await call(one.token, "GET", "/v1/lessons?after=0")).body.lessons).toHaveLength(1);
});

test("free up to 3 people, more with a licence for this team", async () => {
  const team = newTeam("Web", "Asha");
  const spare = await invite(team.token);
  await computer(await invite(team.token));
  await computer(await invite(team.token));
  expect((await call(team.token, "POST", "/v1/invites", {})).status).toBe(402);
  // An invite from before the team was full does not get around the limit
  expect((await call(null, "POST", "/v1/join", { invite: spare, name: "Di" })).status).toBe(402);

  const expires = new Date(now + 30 * DAY).toISOString().slice(0, 10);
  const other = generateKeyPairSync("ed25519").privateKey;
  const good = licence({ team: team.teamId, seats: 4, expires });
  const [body, sig] = good.split(".");
  const forged = Buffer.from(JSON.stringify({ team: team.teamId, seats: 99, expires })).toString("base64url");
  for (const bad of [licence({ team: team.teamId, seats: 9, expires }, other), licence({ team: "other", seats: 9, expires }), `${forged}.${sig}`, body!, "x"])
    expect((await call(team.token, "PUT", "/v1/licence", { licence: bad })).status).toBe(400);
  expect((await call(team.token, "PUT", "/v1/licence", { licence: good })).body).toMatchObject({ kind: "active", seats: 4 });
  // The refused join did not use the invite up
  expect((await call(null, "POST", "/v1/join", { invite: spare, name: "Di" })).status).toBe(200);
  expect((await call(team.token, "POST", "/v1/invites", {})).body.error.code).toBe("no_seats");
});

test("an expired licence stops invites and new lessons after 14 days, never reading", async () => {
  const team = newTeam("Web", "Asha");
  const expires = new Date(now + DAY).toISOString();
  await call(team.token, "PUT", "/v1/licence", { licence: licence({ team: team.teamId, seats: 10, expires }) });
  const people = [];
  for (let i = 0; i < 4; i++) people.push(await computer(await invite(team.token), `P${i}`));
  const [a, b] = people as [typeof people[0] & {}, typeof people[0] & {}];
  saveLesson(a.db, proven());
  await push(a.db, a.opts);

  now += 14 * DAY; // 13 days past the end
  saveLesson(a.db, proven({ lesson: "Learned in the last days." }));
  expect(await push(a.db, a.opts)).toMatchObject({ shared: 1 });
  await invite(team.token);

  now += 2 * DAY;
  saveLesson(a.db, proven({ lesson: "Learned too late." }));
  expect(await push(a.db, a.opts)).toMatchObject({ shared: 0, error: expect.stringContaining("expired") });
  expect((await call(team.token, "POST", "/v1/invites", {})).status).toBe(402);
  expect(await pull(b.db, b.opts)).toEqual({ received: 2, retired: 0, erased: 0 });
  const id = listLessons(b.db)[0]!.id;
  expect((await call(team.token, "POST", `/v1/lessons/${id}/retire`, {})).status).toBe(200);

  await call(team.token, "PUT", "/v1/licence", { licence: licence({ team: team.teamId, seats: 10, expires: new Date(now + DAY).toISOString() }) });
  expect(await push(a.db, a.opts)).toMatchObject({ shared: 1 });
});

test("removing someone stops their token and their invites at once", async () => {
  const team = newTeam("Web", "Asha");
  const second = await computer(await invite(team.token, "owner"));
  const kept = await invite(second.token);
  saveLesson(second.db, proven());
  await push(second.db, second.opts);
  expect((await call(team.token, "DELETE", `/v1/members/${second.id}`)).status).toBe(200);

  expect((await call(second.token, "GET", "/v1/lessons?after=0")).status).toBe(401);
  expect((await call(null, "POST", "/v1/join", { invite: kept, name: "Back" })).status).toBe(403);
  const r = await pull(second.db, second.opts);
  expect(r.error).toContain("not valid");
  expect(listLessons(second.db)).toHaveLength(1);
  expect((await call(team.token, "GET", "/v1/lessons?after=0")).body.lessons).toHaveLength(1);
  // The last owner cannot be removed, or lose the way back in
  expect((await call(team.token, "DELETE", "/v1/me")).status).toBe(409);
});

test("tokens and invites are kept only as hashes; invites work once and expire", async () => {
  const team = newTeam("Web", "Asha");
  const inv = await invite(team.token), late = await invite(team.token);
  const tables = ["members", "invites", "audit"].map((t) => JSON.stringify(server.store.db.prepare(`SELECT * FROM ${t}`).all())).join();
  for (const t of [team.token, inv]) expect(tables).not.toContain(t.split("_")[2]);

  expect((await call(inv, "GET", "/v1/me")).status).toBe(401);
  expect((await call(null, "POST", "/v1/join", { invite: inv, name: "Bo" })).status).toBe(200);
  expect((await call(null, "POST", "/v1/join", { invite: inv, name: "Bo" })).status).toBe(403);
  now += 8 * DAY;
  expect((await call(null, "POST", "/v1/join", { invite: late, name: "Bo" })).status).toBe(403);
  const wrong = team.token.slice(0, -1) + (team.token.endsWith("0") ? "1" : "0");
  expect((await call(wrong, "GET", "/v1/me")).status).toBe(401);
  const fresh = server.store.recoverMember(team.memberId);
  expect((await call(team.token, "GET", "/v1/me")).status).toBe(401);
  expect((await call(fresh, "GET", "/v1/me")).status).toBe(200);
});

test("a report sent twice or out of order counts once", async () => {
  const team = newTeam("Web", "Asha");
  const a = await computer(team.token), b = await computer(await invite(team.token));
  saveLesson(a.db, proven());
  await push(a.db, a.opts);
  await pull(b.db, b.opts);
  a.db.exec("UPDATE smriti_lessons SET shown = 5, helped = 3, failed = 1");
  b.db.exec("UPDATE smriti_lessons SET shown = 2, helped = 1");
  for (let i = 0; i < 3; i++) expect((await push(a.db, a.opts)).reported).toBe(1);
  await push(b.db, b.opts);
  const stats = (await call(team.token, "GET", "/v1/stats")).body;
  expect(stats).toMatchObject({ shown: 7, helped: 4, failed: 1, lessons: { shared: 1 } });
  expect(stats.projects).toEqual([{ project: "web", lessons: 1, shown: 7, helped: 4, failed: 1 }]);
  expect(stats.members.map((m: any) => [m.name, m.lessons, m.shown])).toEqual([["Asha", 1, 5], ["Bo", 0, 2]]);
  expect((await call(b.token, "GET", "/v1/stats")).body.members.map((m: any) => m.name)).toEqual(["Bo"]);

  const id = listLessons(a.db)[0]!.id, device = crypto.randomUUID();
  const report = (shown: any) => call(b.token, "POST", "/v1/outcomes", { device, outcomes: [{ lessonId: id, shown, helped: 0, failed: 0 }] });
  await report(4); await report(4); await report(3);
  expect((await call(team.token, "GET", "/v1/stats")).body.shown).toBe(11);
  for (const bad of [-1, 1.5, "4", 1e9]) expect((await report(bad)).status).toBe(400);
});

test("a lesson retired or deleted here stays so; the team's own retirement can be undone", async () => {
  const team = newTeam("Web", "Asha");
  const a = await computer(team.token), b = await computer(await invite(team.token)), c = await computer(await invite(team.token));
  const { id } = saveLesson(a.db, proven());
  await push(a.db, a.opts);
  await pull(b.db, b.opts);
  await pull(c.db, c.opts);
  setLessonStatus(b.db, id, "retired");

  await call(team.token, "POST", `/v1/lessons/${id}/retire`, {});
  expect(await pull(c.db, c.opts)).toEqual({ received: 0, retired: 1, erased: 0 });
  expect(getLesson(c.db, id)!.status).toBe("retired");
  expect(await pull(b.db, b.opts)).toEqual({ received: 0, retired: 0, erased: 0 });
  await call(team.token, "POST", `/v1/lessons/${id}/approve`, {});
  await pull(b.db, b.opts);
  await pull(c.db, c.opts);
  expect(getLesson(c.db, id)!.status).toBe("proven");
  expect(getLesson(b.db, id)!.status).toBe("retired");
});

test("a server that is down or slow never breaks local use", async () => {
  const team = newTeam("Web", "Asha");
  const b = await computer(await invite(team.token));
  saveLesson(b.db, proven());
  const { url } = server;
  await server.stop();
  expect(await push(b.db, b.opts)).toMatchObject({ offline: true, shared: 0 });
  expect(await pull(b.db, b.opts)).toMatchObject({ offline: true, received: 0 });

  const slow = Bun.serve({ port: Number(new URL(url).port), hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
  const t = Date.now();
  expect(await pull(b.db, { ...b.opts, timeoutMs: 100 })).toMatchObject({ offline: true });
  expect(Date.now() - t).toBeLessThan(2000);
  await slow.stop(true);
  expect(listLessons(b.db)).toHaveLength(1);
  start();
  expect(await leave(b.opts)).toMatchObject({ left: true });
  expect(readTeamConfig(b.opts)).toBeNull();
  expect(await push(b.db, b.opts)).toMatchObject({ error: expect.stringContaining("not in a team") });
});

test("the token is kept private and only sent over https or on this computer", async () => {
  const team = newTeam("Web", "Asha");
  const a = await computer(team.token);
  if (process.platform !== "win32") expect(statSync(a.opts.configPath).mode & 0o777).toBe(0o600);
  for (const bad of ["http://example.com", "http://localhost.example.com", "ftp://localhost", "https://a:b@example.com", "nope"])
    expect(() => checkUrl(bad)).toThrow();
  for (const good of ["https://example.com/", "http://localhost:7420", "http://127.0.0.1:1", "http://[::1]:1"]) checkUrl(good);
});

test("oversize bodies are refused, with or without a length header", async () => {
  const team = newTeam("Web", "Asha");
  const big = "x".repeat(3 * 1024 * 1024);
  const send = (path: string, body: BodyInit, token?: string) =>
    fetch(server.url + path, { method: "POST", body, headers: token ? { Authorization: `Bearer ${token}` } : {} }).then((r) => r.status);
  expect(await send("/v1/lessons", big, team.token)).toBe(413);
  expect(await send("/v1/join", big.slice(0, 9000))).toBe(413);
  const stream = () => new ReadableStream({
    start(c) { for (let i = 0; i < 30; i++) c.enqueue(new TextEncoder().encode(big.slice(0, 100_000))); c.close(); },
  });
  expect(await send("/v1/join", stream())).toBe(413);
  expect(await send("/v1/lessons", stream(), team.token)).toBe(413);
  expect((await call(team.token, "GET", "/v1/me")).status).toBe(200);
});

test("joins are rate limited", async () => {
  await server.stop();
  start({ joinLimit: 3 });
  const team = newTeam("Web", "Asha");
  const inv = await invite(team.token);
  const tryJoin = async (invite: string) => (await call(null, "POST", "/v1/join", { invite, name: "x" })).status;
  for (let i = 0; i < 3; i++) expect(await tryJoin("smi_no")).toBe(403);
  expect(await tryJoin(inv)).toBe(429);
  now += 11 * 60_000;
  expect(await tryJoin(inv)).toBe(200);
});

test("the page escapes lessons, guards its forms and lets a reviewer decide", async () => {
  const team = newTeam("<b>Web</b>", "Asha");
  const evil = `<script>alert(1)</script>`;
  await call(team.token, "POST", "/v1/lessons", {
    lessons: [proven({ title: evil, trigger: `"><img src=x onerror=alert(1)>`, project: "<i>p</i>", files: ["<u>f"], evidence: [{ sessionId: "s", quote: evil }] })],
  });
  expect(await (await fetch(server.url)).text()).not.toContain("Web");
  expect((await post("/sign-in", { token: "wrong" })).status).toBe(401);
  const signedIn = await post("/sign-in", { token: team.token });
  expect(signedIn.status).toBe(303);
  const set = signedIn.headers.get("set-cookie")!;
  expect(set).toContain("HttpOnly");
  expect(set).toContain("SameSite=Strict");
  const Cookie = set.split(";")[0]!;

  const res = await fetch(server.url, { headers: { Cookie } });
  const page = await res.text();
  expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  for (const raw of ["<script", "<img", "<i>p", "<u>f", "<b>Web"]) expect(page).not.toContain(raw);

  const field = (name: string) => page.match(new RegExp(`name="${name}" value="([^"]+)"`))![1]!;
  const decide = { id: field("id"), version: field("version"), to: "shared" };
  expect((await post("/review", decide)).status).toBe(401);
  expect((await post("/review", decide, { Cookie })).status).toBe(403);
  expect((await post("/review", { ...decide, csrf: field("csrf") }, { Cookie, "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
  // The cookie is for the page only
  expect((await fetch(`${server.url}/v1/me`, { headers: { Cookie } })).status).toBe(401);
  expect((await call(team.token, "GET", "/v1/lessons?after=0")).body.lessons).toHaveLength(0);
  expect((await post("/review", { ...decide, csrf: field("csrf") }, { Cookie })).status).toBe(303);
  expect((await call(team.token, "GET", "/v1/lessons?after=0")).body.lessons).toHaveLength(1);

  // Erasing asks first
  const erase = { id: decide.id, csrf: field("csrf") };
  const ask = await post("/erase", erase, { Cookie });
  expect(ask.status).toBe(200);
  const question = await ask.text();
  expect(question).toContain("Erase for good");
  expect(question).not.toContain("<script");
  expect((await call(team.token, "GET", "/v1/lessons?after=0")).body.lessons).toHaveLength(1);
  expect((await post("/erase", { ...erase, confirm: "yes" }, { Cookie })).status).toBe(303);
  expect((await call(team.token, "GET", "/v1/lessons?after=0")).body).toMatchObject({ lessons: [], erased: [decide.id] });

  // A plain member sees results, not the queue, and cannot decide by hand
  const m = await computer(await invite(team.token));
  const theirs = await (await fetch(server.url, { headers: { Cookie: await webCookie(m.token) } })).text();
  expect(theirs).not.toContain("Waiting for review");
  expect(theirs).not.toContain("Stop using it");
});

test("the audit log says who did what", async () => {
  const team = newTeam("Web", "Asha");
  const b = await computer(await invite(team.token));
  await call(team.token, "DELETE", `/v1/members/${b.id}`);
  const { entries } = (await call(team.token, "GET", "/v1/audit")).body;
  expect(entries.map((e: any) => `${e.who} ${e.action}`)).toEqual(["Asha removed", "Bo joined", "Asha invited", "Asha created the team"]);
});

test("the commands work from create to leave", async () => {
  const db = new Database(":memory:");
  open.push(db);
  initializeLessonTables(db);
  const old = { config: Bun.env.SMRITI_TEAM_CONFIG, log: console.log };
  const file = (Bun.env.SMRITI_TEAM_CONFIG = joinPath(dir, "cli", "team.json"));
  let said = "";
  console.log = (...a) => void (said += a.join(" ") + "\n");
  const run = async (...args: string[]) => { said = ""; await runTeamCommand(args, db); return said; };
  try {
    const made = await run("create", "Web", "--owner", "Asha", "--db", joinPath(dir, "server.sqlite"));
    await run("join", server.url, made.match(/smm_\S+/)![0]);
    const { id } = saveLesson(db, proven());
    expect(await run("push")).toContain("waiting for review 1");
    expect(await run("invite", "--role", "reviewer")).toContain("smi_");
    const list = await run("members");
    expect(list).toContain("1 of 3 seats used");
    expect(await run("remove", list.match(/until \S+ {2}(\w+)/)![1]!)).toContain("Cancelled");
    expect(await run("status")).toContain("1 waiting for review");
    await expect(run("role", "Asha", "member")).rejects.toThrow("at least one owner");
    await expect(run("erase", "x")).rejects.toThrow("not a lesson id");
    expect(await run("erase", id)).toContain("Erased");
    expect(getLesson(db, id)!.status).toBe("retired");
    expect(await run("status")).toContain("0 waiting for review");
    await expect(run("leave")).rejects.toThrow("at least one owner");
    expect(existsSync(file)).toBe(true);
    await expect(run("nonsense")).rejects.toThrow("Unknown command");
    expect(readFileSync(file, "utf8")).toContain("smm_");
  } finally {
    console.log = old.log;
    if (old.config === undefined) delete Bun.env.SMRITI_TEAM_CONFIG; else Bun.env.SMRITI_TEAM_CONFIG = old.config;
  }
});
