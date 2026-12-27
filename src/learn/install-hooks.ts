/**
 * learn/install-hooks.ts - Add Smriti's hooks to Claude Code's settings.json
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const HOOK = resolve(import.meta.dir, "..", "hook.ts");
const EVENTS: Record<string, { matcher?: string }> = {
  SessionStart: {},
  SubagentStart: {},
  UserPromptSubmit: {},
  PostToolUse: { matcher: "Bash|Read|Edit|Write|Grep" },
  PostToolUseFailure: { matcher: "Bash" },
  // Not async: a run started with `claude -p` cancels async hooks when it ends
  Stop: {},
  SubagentStop: {},
};

const isOurs = (h: any) => /smriti.*hook\.ts/.test([h?.command, ...(h?.args ?? [])].join(" ")) || h?.args?.includes(HOOK);

/** Returns the settings with our hooks added (or removed), leaving all others alone. */
export function withHooks(settings: any, install: boolean, review = false, bun = process.execPath): any {
  const hooks: Record<string, any[]> = { ...(settings.hooks ?? {}) };
  for (const event of Object.keys(hooks)) {
    hooks[event] = hooks[event]!
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => !isOurs(h)) }))
      .filter((g) => g.hooks.length > 0);
    if (hooks[event]!.length === 0) delete hooks[event];
  }
  if (install) {
    for (const [event, o] of Object.entries(EVENTS)) {
      (hooks[event] ??= []).push({
        ...(o.matcher ? { matcher: o.matcher } : {}),
        hooks: [{ type: "command", command: bun, args: review && event === "Stop" ? [HOOK, "--review"] : [HOOK], timeout: 10 }],
      });
    }
  }
  const { hooks: _, ...rest } = settings;
  return Object.keys(hooks).length ? { ...rest, hooks } : rest;
}

export function writeHooks(settingsPath: string, install: boolean, review = false): { path: string; backup: string | null } {
  let settings: any = {};
  let backup: string | null = null;
  if (existsSync(settingsPath)) {
    // Throws on a file that is not JSON rather than replacing it
    settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    backup = settingsPath + ".before-smriti";
    copyFileSync(settingsPath, backup);
  } else mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(withHooks(settings, install, review), null, 2) + "\n");
  return { path: settingsPath, backup };
}

export const userSettings = () => join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || "", ".claude"), "settings.json");
