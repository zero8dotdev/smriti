/**
 * team-server/web.ts - The one page people look at
 *
 * Rendered on the server with no scripts and nothing loaded from elsewhere.
 * Every value goes through the html`` tag, which escapes it.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { readBody, type Ctx } from "./server";
import { ApiError, WEB_SESSION_DAYS, type Member, type TeamLesson, type TeamStore } from "./store";
import { FREE_SEATS } from "./licence";

const COOKIE = "smriti_team";
const MAX_FORM = 8 * 1024;
const PAGE_SIZE = 100;

// =============================================================================
// Escaping
// =============================================================================

class Html {
  constructor(readonly text: string) {}
}
type Part = Html | string | number | null | undefined | false | Part[];

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };
function render(p: Part): string {
  if (p === null || p === undefined || p === false) return "";
  if (Array.isArray(p)) return p.map(render).join("");
  if (p instanceof Html) return p.text;
  return String(p).replace(/[&<>"'`]/g, (c) => ESCAPES[c]!);
}
function html(strings: TemplateStringsArray, ...values: Part[]): Html {
  return new Html(strings.reduce((out, s, i) => out + render(values[i - 1]) + s));
}

// =============================================================================
// Requests
// =============================================================================

export async function handlePage(req: Request, url: URL, ctx: Ctx): Promise<Response> {
  const session = cookie(req);
  const me = session ? ctx.store.webMember(session) : null;
  try {
    if (req.method === "GET" && url.pathname === "/") return page(me ? dashboard(ctx.store, me, session!) : signIn());
    if (req.method !== "POST") throw new ApiError(404, "not_found", "There is no page here.");

    // Browsers send this themselves and a page cannot fake it
    const site = req.headers.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") throw new ApiError(403, "other_site", "This form was sent from another site.");

    if (url.pathname === "/sign-in") {
      ctx.limit();
      const given = (await form(req)).get("token")?.trim() ?? "";
      const member = ctx.store.authenticate(given);
      if (!member) return page(signIn("That token is not valid. It starts with smm_."), 401);
      return goHome(setCookie(ctx.store.signIn(member), ctx.https));
    }

    if (!me) return page(signIn("Sign in first."), 401);
    const f = await form(req);
    if (!sameText(f.get("csrf") ?? "", csrf(session!))) throw new ApiError(403, "stale_form", "This form is out of date. Go back and reload the page.");
    switch (url.pathname) {
      case "/sign-out":
        ctx.store.signOut(session!);
        return goHome(setCookie("", ctx.https));
      case "/review": {
        const to = f.get("to");
        const version = Number(f.get("version") || NaN);
        if ((to !== "shared" && to !== "retired") || !Number.isInteger(version)) throw new ApiError(400, "bad_request", "The form is incomplete.");
        ctx.store.review(me, f.get("id") ?? "", to, version);
        return goHome();
      }
      case "/erase": {
        const id = f.get("id") ?? "";
        if (f.get("confirm") !== "yes") return page(confirmErase(ctx.store.lesson(me, id), session!));
        ctx.store.erase(me, id);
        return goHome();
      }
      case "/settings":
        ctx.store.setAlwaysReview(me, f.get("alwaysReview") === "on");
        return goHome();
    }
    throw new ApiError(404, "not_found", "There is no page here.");
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    return page(html`<main class="narrow"><h1>That did not work</h1><p>${e.message}</p><p><a href="/">Back to the team page</a></p></main>`, e.status);
  }
}

async function form(req: Request): Promise<URLSearchParams> {
  if (!req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded"))
    throw new ApiError(415, "bad_request", "The form could not be read.");
  return new URLSearchParams(await readBody(req, MAX_FORM));
}

function cookie(req: Request): string | null {
  return req.headers.get("cookie")?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=(sms_[0-9a-f_]{1,100})(?:;|$)`))?.[1] ?? null;
}

function setCookie(session: string, https: boolean): string {
  return `${COOKIE}=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${session ? WEB_SESSION_DAYS * 86400 : 0}${https ? "; Secure" : ""}`;
}

/** Tied to the web session, so it needs no storage and stops working with it. */
const csrf = (session: string) => createHmac("sha256", session).update("smriti team form").digest("hex");

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function goHome(cookieHeader?: string): Response {
  const headers = new Headers({ Location: "/", "Cache-Control": "no-store" });
  if (cookieHeader) headers.set("Set-Cookie", cookieHeader);
  return new Response(null, { status: 303, headers });
}

// =============================================================================
// The page
// =============================================================================

const CSS = `
:root { color-scheme: light dark; --bg: #fafaf8; --card: #fff; --ink: #1f2320; --soft: #5c645e; --line: #dfe2dc; --accent: #25603f; --on-accent: #fff; --warn: #8a4b00; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #161917; --card: #1e2220; --ink: #e8ebe7; --soft: #a3aca5; --line: #343a36; --accent: #8fd0a9; --on-accent: #11291b; --warn: #f0b566; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.55 system-ui, sans-serif; }
main { max-width: 46rem; margin: 0 auto; padding: 1.5rem 1rem 4rem; }
main.narrow { max-width: 26rem; padding-top: 12vh; }
header { display: flex; flex-wrap: wrap; gap: .5rem 1rem; align-items: center; justify-content: space-between; }
h1 { font-size: 1.5rem; line-height: 1.25; margin: 0; overflow-wrap: anywhere; }
h2 { font-size: 1.15rem; margin: 2.5rem 0 .75rem; }
h3 { font-size: 1rem; margin: 0 0 .5rem; overflow-wrap: anywhere; }
p { margin: .5rem 0; }
a { color: var(--accent); }
.soft { color: var(--soft); font-size: .9rem; }
.warn { color: var(--warn); }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 1rem; margin: 0 0 .75rem; }
dl { margin: 0; }
dt { color: var(--soft); font-size: .85rem; margin-top: .6rem; }
dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
code { font: .875em/1.5 ui-monospace, monospace; overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: 1rem; }
button, input[type=password] { font: inherit; min-height: 2.75rem; border-radius: 6px; border: 1px solid var(--line); padding: .4rem .9rem; background: var(--card); color: var(--ink); }
button { cursor: pointer; }
button.danger { background: var(--warn); border-color: var(--warn); color: var(--card); }
button.main { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
input[type=password] { width: 100%; margin: .35rem 0 .75rem; border-color: var(--soft); }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: .5rem .4rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--soft); font-weight: 500; font-size: .85rem; }
th:first-child, td:first-child { text-align: left; padding-left: 0; overflow-wrap: anywhere; }
summary { cursor: pointer; min-height: 2rem; }
ul { list-style: none; padding: 0; margin: 0; }
li { padding: .4rem 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
`;
const CSS_HASH = new Bun.CryptoHasher("sha256").update(CSS).digest("base64");

function page(body: Html, status = 200): Response {
  const doc = html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Smriti team lessons</title><style>${new Html(CSS)}</style></head><body>${body}</body></html>`;
  return new Response(doc.text, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${CSS_HASH}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    },
  });
}

function signIn(problem?: string): Html {
  return html`<main class="narrow"><h1>Smriti team lessons</h1>
${problem && html`<p class="warn" role="alert">${problem}</p>`}
<form method="post" action="/sign-in">
<p><label for="token">Your member token</label>
<input id="token" name="token" type="password" autocomplete="current-password" required autofocus></p>
<button class="main">Sign in</button></form>
<p class="soft">To see your token, run <code>smriti team status --show-token</code> on the computer you joined from.</p></main>`;
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const day = (iso: string) => iso.slice(0, 10);
const projectName = (p: string | null) => p ?? "All projects";

const csrfField = (session: string) => html`<input type="hidden" name="csrf" value="${csrf(session)}">`;

function confirmErase(l: TeamLesson, session: string): Html {
  return html`<main><h1>Erase this lesson?</h1>
<p>Its text, proof and results are deleted from this server for good, and other computers drop it the next time they pull. To only stop using it, go back and choose that instead.</p>
<article class="card">${lessonBody(l)}</article>
<form method="post" action="/erase" class="actions">${csrfField(session)}<input type="hidden" name="id" value="${l.id}"><button class="danger" name="confirm" value="yes">Erase for good</button></form>
<p><a href="/">Keep it and go back</a></p></main>`;
}

function dashboard(store: TeamStore, me: Member, session: string): Html {
  const canReview = me.role !== "member";
  const stats = store.stats(me);
  const { members, licence } = store.members(me);
  const { alwaysReview } = store.settings(me);
  const waiting = canReview ? store.lessons(me, "waiting", PAGE_SIZE) : [];
  const shared = store.lessons(me, "shared", PAGE_SIZE);
  const retired = canReview ? store.lessons(me, "retired", PAGE_SIZE) : [];
  const key = csrfField(session);
  const review = (l: TeamLesson, buttons: Html) =>
    html`<form method="post" action="/review" class="actions">${key}<input type="hidden" name="id" value="${l.id}"><input type="hidden" name="version" value="${l.version}">${buttons}<button formaction="/erase">Erase</button></form>`;
  const cut = (shown: number, all: number) => all > shown && html`<p class="soft">Showing ${shown} of ${all}.</p>`;

  return html`<main>
<header><div><h1>${me.team}</h1><span class="soft">Signed in as ${me.name}, ${me.role}</span></div>
<form method="post" action="/sign-out">${key}<button>Sign out</button></form></header>
${licenceNote(licence)}

${canReview && html`<h2>Waiting for review</h2>
${waiting.length === 0 && html`<p class="soft">Nothing is waiting.</p>`}
${waiting.map((l) => html`<article class="card">${lessonBody(l)}
${review(l, html`<button class="main" name="to" value="shared">Share with the team</button><button name="to" value="retired">Turn down</button>`)}</article>`)}
${cut(waiting.length, stats.lessons.waiting)}`}

<h2>What the lessons did</h2>
<p>${plural(stats.lessons.shared, "lesson")} in use. Agents were given them ${plural(stats.shown, "time")}: they helped ${plural(stats.helped, "time")} and did not help ${plural(stats.failed, "time")}.</p>
${stats.projects.length > 0 && html`<table><thead><tr><th scope="col">Project</th><th scope="col">Lessons</th><th scope="col">Given</th><th scope="col">Helped</th><th scope="col">Did not help</th></tr></thead><tbody>
${stats.projects.map((p) => html`<tr><td>${projectName(p.project)}</td><td>${p.lessons}</td><td>${p.shown}</td><td>${p.helped}</td><td>${p.failed}</td></tr>`)}</tbody></table>`}

<h2>Lessons in use</h2>
${shared.length === 0 && html`<p class="soft">None yet. Anyone on the team can send theirs with <code>smriti team push</code>.</p>`}
${shared.map((l) => html`<details class="card"><summary>${l.title} <span class="soft">${counts(l)}</span></summary>${lessonBody(l, false)}
${canReview && review(l, html`<button name="to" value="retired">Stop using it</button>`)}</details>`)}
${cut(shared.length, stats.lessons.shared)}

${retired.length > 0 && html`<h2>No longer used</h2>
${retired.map((l) => html`<details class="card"><summary>${l.title}</summary>${lessonBody(l, false)}
${review(l, html`<button name="to" value="shared">Share with the team</button>`)}</details>`)}
${cut(retired.length, stats.lessons.retired)}`}

<h2>Members</h2>
<p>${licence.used} of ${licence.seats} seats used.</p>
<table><thead><tr><th scope="col">Name</th><th scope="col">Role</th><th scope="col">Joined</th></tr></thead><tbody>
${members.map((m) => html`<tr><td>${m.name}</td><td>${m.role}</td><td>${day(m.joinedAt)}</td></tr>`)}</tbody></table>
${me.role === "owner" && html`<p class="soft">Invite someone with <code>smriti team invite</code>.</p>

<h2>Settings</h2>
<form method="post" action="/settings">${key}
<label><input type="checkbox" name="alwaysReview" ${alwaysReview && new Html("checked")}> Review every lesson, even when it comes with proof</label>
<p class="soft">Lessons for all projects, or given at the start of every session, are always reviewed.</p>
<div class="actions"><button>Save</button></div></form>`}

${canReview && html`<h2>Recent activity</h2>
<ul>${store.audit(me, undefined, 20).map((a) => html`<li>${a.who} ${a.action}${a.detail && html` (${a.detail})`} <span class="soft">${day(a.at)}</span></li>`)}</ul>`}
</main>`;
}

const counts = (l: TeamLesson) => `given ${plural(l.shown, "time")}, helped ${l.helped}, did not help ${l.failed}`;

/** Everything an agent would act on, so nothing can be approved unseen. */
function lessonBody(l: TeamLesson, title = true): Html {
  return html`${title && html`<h3>${l.title}</h3>`}
<p class="soft">${projectName(l.project)}, from ${l.pushedBy}${l.always && ", given at the start of every session"}</p>
<dl><dt>When</dt><dd>${l.trigger}</dd><dt>What to do</dt><dd>${l.lesson}</dd>
${l.command && html`<dt>Command</dt><dd><code>${l.command}</code></dd>`}
${l.errorSignature && html`<dt>Error it answers</dt><dd><code>${l.errorSignature}</code></dd>`}
${l.files.length > 0 && html`<dt>Files</dt><dd><code>${l.files.join("\n")}</code></dd>`}</dl>
${l.evidence.length === 0
    ? html`<p class="warn">No proof came with this lesson.</p>`
    : html`<details${title && new Html(" open")}><summary>Where it comes from (${plural(l.evidence.length, "session")})</summary>${l.evidence.map((e) => html`<dl>
${e.failedCommand && html`<dt>This failed</dt><dd><code>${e.failedCommand}</code></dd>`}
${e.error && html`<dt>With this error</dt><dd><code>${e.error}</code></dd>`}
${e.passedCommand && html`<dt>This worked</dt><dd><code>${e.passedCommand}</code></dd>`}
${e.quote && html`<dt>From the session</dt><dd>${e.quote}</dd>`}</dl>`)}</details>`}`;
}

function licenceNote(l: ReturnType<TeamStore["licence"]>): Part {
  if (l.kind === "grace")
    return html`<p class="warn">The licence ran out on ${day(l.expires!)}. New lessons and invites stop on ${day(l.graceEnds!)}; reading goes on.</p>`;
  if (l.kind === "expired" && !l.canPush)
    return html`<p class="warn">The licence ran out on ${day(l.expires!)}. Everyone can still read lessons, but new lessons and invites are paused until it is renewed.</p>`;
  if (l.kind === "invalid")
    return html`<p class="warn">The licence cannot be checked on this server, so the team counts as free, with ${FREE_SEATS} seats.</p>`;
  return null;
}
