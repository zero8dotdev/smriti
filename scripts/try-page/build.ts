/** Build the try-it page into a folder ready to publish: bun scripts/try-page/build.ts <out dir> [sqlite-wasm dist dir] */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const out = process.argv[2];
if (!out) { console.error("usage: bun scripts/try-page/build.ts <out dir>"); process.exit(1); }
mkdirSync(out, { recursive: true });
const r = await Bun.build({
  entrypoints: [join(import.meta.dir, "engine.ts")], outdir: out, target: "browser", format: "esm",
  plugins: [{ name: "no-node", setup(b) {
    b.onResolve({ filter: /^(node:fs|node:path|bun:sqlite)$/ }, (a) => ({ path: a.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const readFileSync = () => ''; export const existsSync = () => false;", loader: "js" }));
  } }],
});
if (!r.success) { console.error(r.logs); process.exit(1); }
const here = (f: string) => join(import.meta.dir, f);
for (const f of ["sessions.json", "lessons.json"]) cpSync(here(f), join(out, f));

const status = JSON.parse(readFileSync(here("status.json"), "utf8"));
const ranks = JSON.parse(readFileSync(here("ranks.json"), "utf8"));
const js = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
const data = `const RANKS=${js(ranks)},UPDATED=${js(status.updated)},ROWS=${js(status.rows)},NOTE=${js(status.note)},NEEDS=${js(status.needs)};`;
writeFileSync(join(out, "index.html"), readFileSync(here("index.html"), "utf8").replace("/*DATA*/", () => data));

// SQLite for the browser, not a dependency of Smriti itself:
//   npm pack @sqlite.org/sqlite-wasm && tar xzf *.tgz
const sqlite = process.argv[3];
if (sqlite) {
  const main = [...new Bun.Glob("sqlite3-bundler-friendly*.mjs").scanSync(sqlite)][0]!;
  cpSync(join(sqlite, main), join(out, "sqlite3.js"));
  cpSync(join(sqlite, "sqlite3.wasm"), join(out, "sqlite3.wasm"));
}
console.log("built", out);
