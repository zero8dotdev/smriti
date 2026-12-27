/**
 * learn/project.ts - Which project a folder belongs to, the same on every machine
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/**
 * The git remote as "owner/repo", so teammates with different folder layouts
 * share lessons. Without a remote, the repository folder's name. Reads the git
 * files directly: starting `git` on every hook call would double its cost.
 */
export function projectOf(cwd: string): string {
  let dir = resolve(cwd);
  for (;;) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) return remoteSlug(dotGit) ?? basename(dir).toLowerCase();
    const up = dirname(dir);
    if (up === dir) return basename(resolve(cwd)).toLowerCase() || "home";
    dir = up;
  }
}

function remoteSlug(dotGit: string): string | null {
  try {
    let gitDir = dotGit;
    if (statSync(dotGit).isFile()) {
      // Worktree or submodule: "gitdir: <path>", whose commondir holds the config
      const to = readFileSync(dotGit, "utf8").replace(/^gitdir:\s*/, "").trim();
      gitDir = isAbsolute(to) ? to : resolve(dirname(dotGit), to);
      const common = join(gitDir, "commondir");
      if (existsSync(common)) gitDir = resolve(gitDir, readFileSync(common, "utf8").trim());
    }
    const config = readFileSync(join(gitDir, "config"), "utf8");
    const url = config.match(/\[remote "origin"\][^[]*?\n\s*url\s*=\s*(\S+)/)?.[1];
    const slug = url?.replace(/\/+$/, "").replace(/\.git$/, "").match(/([^/:]+\/[^/:]+)$/)?.[1];
    return slug?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}
