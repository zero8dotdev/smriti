/**
 * team-server/cli.ts - `smriti team ...`
 */

import type { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join as joinPath } from "node:path";
import { AUTHOR } from "../config";
import { join, leave, pull, push, readTeamConfig, request, teamLessonId, type TeamConfig } from "./client";
import { startTeamServer } from "./server";
import { TeamStore, type Member } from "./store";

const USAGE = `Share proven lessons with your team

On the server:
  smriti team serve [--port 7420] [--host 127.0.0.1] [--db <file>] [--trust-proxy]
  smriti team create <name> [--owner <your name>] [--db <file>]
  smriti team recover <member name or id> [--db <file>]   New token for someone who lost theirs

On your computer:
  smriti team join <address> <token> [--name <your name>]
  smriti team push [--all]        Send proven lessons (--all: also unproven ones, for review)
  smriti team pull                Get what the team shared
  smriti team status [--show-token]
  smriti team leave

For reviewers and owners:
  smriti team erase <lesson id>   Delete a lesson for good, everywhere

For owners:
  smriti team invite [--role member|reviewer|owner]
  smriti team members
  smriti team role <name or id> <member|reviewer|owner>
  smriti team remove <name or id>
  smriti team licence <licence>`;

const VALUE_FLAGS = new Set(["--port", "--host", "--db", "--owner", "--name", "--role"]);
const SWITCHES = new Set(["--trust-proxy", "--all", "--show-token", "--help"]);

function parse(args: string[]): { words: string[]; flags: Map<string, string> } {
  const words: string[] = [], flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (VALUE_FLAGS.has(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value.`);
      flags.set(a, v);
    } else if (SWITCHES.has(a)) flags.set(a, "");
    else if (a.startsWith("--")) throw new Error(`Unknown option ${a}.\n\n${USAGE}`);
    else words.push(a);
  }
  return { words, flags };
}

type MembersAnswer = ReturnType<TeamStore["members"]>;
type Me = { member: Member; licence: ReturnType<TeamStore["licence"]>; settings: { alwaysReview: boolean } };

/** `args` is what follows `smriti team`. `db` is this computer's Smriti database, not the server's. */
export async function runTeamCommand(args: string[], db: Database): Promise<void> {
  const { words: [command = "help", ...words], flags } = parse(args);
  const serverDb = flags.get("--db") ?? Bun.env.SMRITI_TEAM_DB ?? joinPath(homedir(), ".local", "share", "smriti", "team-server.sqlite");
  const config = (): TeamConfig => {
    const c = readTeamConfig();
    if (!c) throw new Error("This computer is not in a team. Join one with: smriti team join <address> <token>");
    return c;
  };
  const word = (what: string): string => {
    if (!words[0]) throw new Error(`Say ${what}.\n\n${USAGE}`);
    return words[0];
  };
  const pick = <T extends { id: string; name: string }>(list: T[], wanted: string): T | undefined => {
    const exact = list.find((x) => x.id === wanted);
    const named = list.filter((x) => x.name.toLowerCase() === wanted.toLowerCase());
    if (!exact && named.length > 1) throw new Error(`Several members are called ${wanted}. Use one of these ids: ${named.map((n) => n.id).join(", ")}`);
    return exact ?? named[0];
  };

  if (flags.has("--help")) return console.log(USAGE);
  switch (command) {
    case "help":
      return console.log(USAGE);

    case "serve": {
      const port = Number(flags.get("--port") ?? 7420);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be a number up to 65535.");
      const server = startTeamServer({ db: serverDb, port, host: flags.get("--host"), trustProxy: flags.has("--trust-proxy") });
      console.log(`Team server running at ${server.url}\nLessons are kept in ${serverDb}`);
      if (!Bun.env.SMRITI_LICENCE_PUBLIC_KEY) console.log("No licence key is set, so teams can have up to 3 people.");
      await new Promise<void>((done) => {
        process.once("SIGINT", done);
        process.once("SIGTERM", done);
      });
      return server.stop();
    }

    case "create": {
      const name = word("what the team is called");
      const store = new TeamStore(serverDb);
      try {
        const t = store.createTeam(name, flags.get("--owner") ?? AUTHOR);
        console.log(`Created ${name} (team id ${t.teamId}).\n\nOn your own computer, run:\n  smriti team join <address of this server> ${t.token}\n\nThis token is yours as the owner and is shown only once.`);
      } finally {
        store.close();
      }
      return;
    }

    case "recover": {
      const wanted = word("whose token to replace");
      const store = new TeamStore(serverDb);
      try {
        const list = store.db.prepare(`SELECT id, name FROM members WHERE removed_at IS NULL`).all() as { id: string; name: string }[];
        const m = pick(list, wanted);
        if (!m) throw new Error(`No member is called ${wanted}.`);
        console.log(`New token for ${m.name}. The old one no longer works.\n  ${store.recoverMember(m.id)}`);
      } finally {
        store.close();
      }
      return;
    }

    case "join": {
      if (words.length < 2) throw new Error("Give the server's address and your token: smriti team join <address> <token>");
      const c = await join(words[0]!, words[1]!, { name: flags.get("--name") });
      console.log(`You are now in ${c.team}.`);
      const r = await pull(db);
      return console.log(r.error ?? `Got ${r.received} lesson${r.received === 1 ? "" : "s"}.`);
    }

    case "invite": {
      const c = config();
      const i = await request<ReturnType<TeamStore["invite"]>>(c, "POST", "/v1/invites", { role: flags.get("--role") ?? "member" });
      return console.log(`Send this to the person you are inviting. It works once, until ${i.expiresAt.slice(0, 10)}:\n  smriti team join ${c.url} ${i.token}`);
    }

    case "push": {
      const r = await push(db, { candidates: flags.has("--all") });
      if (r.shared || r.waiting || !r.error) console.log(`Shared ${r.shared}, waiting for review ${r.waiting}, results reported for ${r.reported}.`);
      for (const x of r.rejected) console.log(`Not sent: ${x.title}. ${x.reason}`);
      if (r.error) fail(r.error);
      return;
    }

    case "pull": {
      const r = await pull(db);
      if (r.error) return fail(r.error);
      return console.log(`Got ${r.received}, retired ${r.retired}, erased ${r.erased}.`);
    }

    case "members": {
      const { members, invites, licence } = await request<MembersAnswer>(config(), "GET", "/v1/members");
      for (const m of members) console.log(`${m.name}  ${m.role}  joined ${m.joinedAt.slice(0, 10)}  ${m.id}`);
      for (const i of invites) console.log(`(open invite)  ${i.role}  until ${i.expiresAt.slice(0, 10)}  ${i.id}`);
      return console.log(`${licence.used} of ${licence.seats} seats used.`);
    }

    case "remove": {
      const c = config();
      const wanted = word("who to remove");
      const { members, invites } = await request<MembersAnswer>(c, "GET", "/v1/members");
      const m = pick(members, wanted);
      if (m) {
        await request(c, "DELETE", `/v1/members/${m.id}`);
        return console.log(`Removed ${m.name}. Their token no longer works; their lessons stay.`);
      }
      const i = invites.find((x) => x.id === wanted);
      if (!i) throw new Error(`No member or open invite matches ${wanted}. See: smriti team members`);
      await request(c, "DELETE", `/v1/invites/${i.id}`);
      return console.log("Cancelled the invite.");
    }

    case "role": {
      const c = config();
      const wanted = word("whose role to change");
      const { members } = await request<MembersAnswer>(c, "GET", "/v1/members");
      const m = pick(members, wanted);
      if (!m) throw new Error(`No member matches ${wanted}. See: smriti team members`);
      if (!words[1]) throw new Error("Say the new role: member, reviewer or owner.");
      await request(c, "POST", `/v1/members/${m.id}/role`, { role: words[1] });
      return console.log(`${m.name} is now ${words[1]}.`);
    }

    case "erase": {
      const c = config();
      const id = word("the id of the lesson to erase");
      if (!/^L[0-9a-f]{10}$/.test(id)) throw new Error(`${id} is not a lesson id. They look like L0123456789.`);
      // Cleaning the server's file can take longer than an ordinary request
      await request(c, "DELETE", `/v1/lessons/${teamLessonId(db, c.teamId, id)}`, undefined, 30_000);
      await pull(db);
      return console.log("Erased from the server. Other computers drop it the next time they pull. Backups of the server may still have it.");
    }

    case "licence": {
      const l = await request<Me["licence"]>(config(), "PUT", "/v1/licence", { licence: word("the licence you were given") });
      return console.log(`Licence added: ${l.seats} seats, until ${l.expires}.`);
    }

    case "leave": {
      const r = await leave();
      if (!r.left) return console.log("This computer is not in a team.");
      return console.log(r.toldServer
        ? "You have left the team. Lessons you already have stay on this computer."
        : "The token is gone from this computer, but the server could not be told. Ask an owner to remove you.");
    }

    case "status": {
      const c = readTeamConfig();
      if (!c) return console.log("This computer is not in a team.");
      console.log(`Team: ${c.team} at ${c.url}`);
      if (flags.has("--show-token")) console.log(`Your token: ${c.token}`);
      try {
        const { member, licence } = await request<Me>(c, "GET", "/v1/me");
        const s = await request<ReturnType<TeamStore["stats"]>>(c, "GET", "/v1/stats");
        console.log(`You: ${member.name}, ${member.role}`);
        console.log(`Seats: ${licence.used} of ${licence.seats} used${licence.expires ? `, licence until ${licence.expires}` : ""}`);
        if (licence.kind === "grace") console.log(`The licence has run out. New lessons and invites stop on ${licence.graceEnds!.slice(0, 10)}.`);
        if (!licence.canPush) console.log("The licence has run out. Reading works; new lessons and invites are paused.");
        console.log(`Lessons: ${s.lessons.shared} in use, ${s.lessons.waiting} waiting for review`);
        console.log(`Given ${s.shown} times: helped ${s.helped}, did not help ${s.failed}`);
      } catch (e) {
        fail((e as Error).message);
      }
      return;
    }
  }
  throw new Error(`Unknown command: team ${command}\n\n${USAGE}`);
}

/** A problem the person should see, without a crash. */
function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}
