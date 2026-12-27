/**
 * test/redact.test.ts - Secret removal.
 *
 * Every fake secret is built at run time from a seeded generator and split
 * prefixes, so secret scanners find nothing in this file.
 */

import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Database } from "bun:sqlite";
import { redact } from "../src/redact";
import { initSmriti, closeDb, upsertSessionMeta, upsertProject } from "../src/db";
import { addMessage } from "../src/qmd";
import { shareKnowledge } from "../src/team/share";
import { syncTeamKnowledge } from "../src/team/sync";
import { generateDocument } from "../src/team/document";
import { formatShareResult } from "../src/format";
import { resolveEntity } from "../src/learn/entities";

const LOWER = "abcdefghijklmnopqrstuvwxyz", UPPER = LOWER.toUpperCase(), DIGITS = "0123456789";
const ALNUM = LOWER + UPPER + DIGITS, HEX = "0123456789abcdef";
let seed = 7;
/** Fake key material. Cycles character classes so that it always looks generated. */
function rnd(n: number, alphabet = ALNUM): string {
  let s = "";
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const set = alphabet === ALNUM ? [LOWER, DIGITS, UPPER][i % 3] : alphabet;
    s += set[Math.floor((seed / 2147483648) * set.length)];
  }
  return s;
}
const j = (...parts: string[]) => parts.join("");
const b64 = (s: string) => Buffer.from(s).toString("base64");
const b64url = (s: string) => Buffer.from(s).toString("base64url");
const clean = (s: string) => redact(s).text;

const jwt = j(b64url('{"alg":"HS256","typ":"JWT"}'), ".", b64url('{"sub":"1234567890"}'), ".", rnd(43));
const pemLines = Array.from({ length: 6 }, () => rnd(64));
const BEGIN = j("-----BEGIN RSA ", "PRIVATE KEY-----"), END = j("-----END RSA ", "PRIVATE KEY-----");

/** [name, secret]: must vanish wherever it stands. */
const KEYS: [string, string][] = [
  ["aws", j("AK", "IA", rnd(16, UPPER + "234567"))],
  ["aws temporary", j("AS", "IA", rnd(16, UPPER + "234567"))],
  ["google api", j("AI", "za", rnd(35))],
  ["google oauth", j("ya", "29.", rnd(60))],
  ["google client secret", j("GOC", "SPX-", rnd(28))],
  ["azure ad", j(rnd(3), "8", "Q~", rnd(34))],
  ["github classic", j("gh", "p_", rnd(36))],
  ["github app", j("gh", "s_", rnd(36))],
  ["github fine-grained", j("github", "_pat_", rnd(22), "_", rnd(59))],
  ["gitlab", j("gl", "pat-", rnd(20))],
  ["slack bot", j("xo", "xb-", rnd(12, DIGITS), "-", rnd(12, DIGITS), "-", rnd(24))],
  ["slack app", j("xa", "pp-1-A", rnd(10), "-", rnd(12, DIGITS), "-", rnd(60))],
  ["slack webhook", j("hooks.slack", ".com/services/T", rnd(8), "/B", rnd(8), "/", rnd(24))],
  ["stripe live", j("sk", "_live_", rnd(24))],
  ["stripe restricted", j("rk", "_test_", rnd(24))],
  ["stripe webhook", j("wh", "sec_", rnd(32))],
  ["openai legacy", j("s", "k-", rnd(48))],
  ["openai project", j("s", "k-proj-", rnd(60), "_", rnd(40))],
  ["anthropic", j("s", "k-ant-", "api03-", rnd(80), "-", rnd(12))],
  ["npm", j("np", "m_", rnd(36))],
  ["pypi", j("py", "pi-AgE", rnd(80))],
  ["hugging face", j("h", "f_", rnd(34))],
  ["sendgrid", j("S", "G.", rnd(22), ".", rnd(43))],
  ["twilio", j("S", "K", rnd(32, HEX))],
  ["telegram", j(rnd(10, DIGITS), ":", "AA", rnd(33))],
  ["discord bot", j("M", rnd(25), ".", rnd(6), ".", rnd(38))],
  ["discord webhook", j("discord.com/api/", "webhooks/", rnd(18, DIGITS), "/", rnd(68))],
  ["digitalocean", j("do", "p_v1_", rnd(64, HEX))],
  ["supabase", j("sb", "p_", rnd(40, HEX))],
  ["supabase secret", j("sb", "_secret_", rnd(31))],
  ["vercel", j("vc", "p_", rnd(56))],
  ["linear", j("lin", "_api_", rnd(40))],
  ["databricks", j("da", "pi", rnd(32, HEX))],
  ["shopify", j("shp", "at_", rnd(32, HEX))],
  ["notion", j("nt", "n_", rnd(46))],
  ["figma", j("fi", "gd_", rnd(40))],
  ["grafana", j("gl", "sa_", rnd(32), "_", rnd(8, HEX))],
  ["vault", j("hv", "s.", rnd(90))],
  ["docker", j("dck", "r_pat_", rnd(27))],
  ["groq", j("gs", "k_", rnd(52))],
  ["atlassian", j("ATA", "TT3", rnd(180))],
  ["jwt", jwt],
];

describe("known key formats", () => {
  for (const [name, secret] of KEYS) {
    test(name, () => {
      for (const wrap of [
        secret, `use ${secret} for it.`, `"${secret}"`, `{\\"k\\":\\"${secret}\\"}`, `a\\n${secret}\\nb`,
        `x=${secret}`, `(${secret})`, `<${secret}>`, `https://h.io/?q=${secret}&b=1`, `line\n${secret}\nline`,
      ]) {
        const out = clean(wrap);
        // Nothing longer than a prefix may remain
        for (let i = 0; i + 12 <= secret.length; i += 4) {
          const piece = secret.slice(i, i + 12);
          if (/^(?:hooks\.slack|discord\.com|https)/.test(secret) && i < 28) continue;
          expect(out).not.toContain(piece);
        }
        expect(out).toContain("[removed: ");
      }
    });
  }

  test("the marker names the kind and the count is right", () => {
    const key = KEYS[0][1];
    expect(redact(`${key} and ${key}`)).toEqual({
      text: "[removed: aws key] and [removed: aws key]",
      found: [{ kind: "aws key", count: 2 }],
    });
  });
});

describe("private keys", () => {
  const whole = [BEGIN, ...pemLines, END].join("\n");
  const cases: Record<string, string> = {
    whole,
    "escaped newlines": whole.replaceAll("\n", "\\n"),
    "doubly escaped newlines": whole.replaceAll("\n", "\\\\n"),
    "no END": [BEGIN, ...pemLines].join("\n"),
    "cut inside a line": [BEGIN, ...pemLines, rnd(30)].join("\n"),
    "escaped, no END": [BEGIN, ...pemLines].join("\\n"),
    "no BEGIN": [...pemLines, END].join("\n"),
    "line numbers": [BEGIN, ...pemLines, END].map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join("\n"),
    "diff": [BEGIN, ...pemLines, END].map((l) => "+" + l).join("\n"),
    "indented yaml": "key: |\n" + [BEGIN, ...pemLines, END].map((l) => "    " + l).join("\n"),
    "encrypted headers": [BEGIN, "Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0123", "", ...pemLines].join("\n"),
    "openssh": whole.replaceAll("RSA", "OPENSSH"),
    "pkcs8": whole.replaceAll("RSA ", ""),
    "crlf": whole.replaceAll("\n", "\r\n"),
  };
  for (const [name, text] of Object.entries(cases)) {
    test(name, () => {
      const out = clean(`before\n${text}\nafter all this`);
      for (const line of pemLines) expect(out).not.toContain(line.slice(20, 40));
      expect(out).toContain("[removed: private key]");
      expect(out).toContain("before");
      expect(out).toContain("after all this");
    });
  }
  test("code that only mentions the header stays", () => {
    const code = `if (s.startsWith("${BEGIN}") && s.endsWith("${END}")) return parse(s);`;
    expect(clean(code)).toBe(code);
  });
  test("public certificates stay", () => {
    const cert = ["-----BEGIN CERTIFICATE-----", ...pemLines, "-----END CERTIFICATE-----"].join("\n");
    expect(clean(cert)).toBe(cert);
  });
});

const PW = j("Tr0ub", "4dor&3x"), TOK = rnd(32), HEXKEY = rnd(32, HEX);

/** [text, secret inside it] */
const NAMED: [string, string][] = [
  [`DB_PASSWORD=${PW}`, PW],
  [`export DB_PASSWORD='${PW}'`, PW],
  [`  - POSTGRES_PASSWORD=${PW}`, PW],
  [`MYSQL_ROOT_PASSWORD: wordpress`, "wordpress"],
  [`JWT_SECRET=my-super-secret-jwt`, "my-super"],
  [`SECRET_KEY_BASE=${HEXKEY}`, HEXKEY],
  [`API_KEY_PROD=${TOK}`, TOK],
  [`ENV APP_SECRET=${TOK}`, TOK],
  [`.env\\nDB_PASS=${PW}\\nX=1`, PW],
  [`"password": "${PW}"`, PW],
  [`{\\"password\\":\\"${PW}\\"}`, PW],
  [`{\\\\\\"clientSecret\\\\\\": \\\\\\"${TOK}\\\\\\"}`, TOK],
  [`password: ${PW}`, PW],
  [`  password: hunter`, "hunter"],
  [`const password: string = "${PW}";`, PW],
  [`password = "correct horse battery staple"`, "horse"],
  [`api_key = "${HEXKEY}"`, HEXKEY],
  [`apiKey: '${TOK}',`, TOK],
  [`x-api-key: ${HEXKEY}`, HEXKEY],
  [`client_secret="${TOK}"`, TOK],
  [`aws_secret_access_key = ${rnd(20)}/${TOK}`, TOK],
  [`AccountName=a;AccountKey=${TOK}${TOK}==;EndpointSuffix=x`, TOK],
  [`Server=db;User Id=sa;Password=${j("Hunter", "2!")};Encrypt=true`, "Hunter2"],
  [`mycli --password ${PW} --verbose`, PW],
  [`mycli --token=${TOK}`, TOK],
  [`mycli --api-key ${TOK}`, TOK],
  [`os.environ["API_KEY"] = "${TOK}"`, TOK],
  [`os.getenv("DB_PASSWORD", "${j("hunt", "er2")}")`, "hunter2"],
  [`builder.password("${j("hunt", "er2")}")`, "hunter2"],
  [`if (token === "${TOK}")`, TOK],
  [`<password>${PW.replace("&", "")}</password>`, "Tr0ub"],
  [`//registry.npmjs.org/:_authToken=${TOK}`, TOK],
  [`https://h.io/cb?access_token=${TOK}&x=1`, TOK],
  [`the password is ${j("hunt", "er2")}.`, "hunter2"],
  [`use the token \`${TOK}\` for staging`, TOK],
  [`api key ${TOK}`, TOK],
  [`token: "${rnd(8, HEX)}-aaaa-4bbb-8ccc-${rnd(12, HEX)}"`, "4bbb-8ccc"],
  [`Authorization: Bearer ${TOK}`, TOK],
  [`-H "Authorization: Basic ${b64("alice:open")}"`, b64("alice:open")],
  [`{"authorization":"token ${HEXKEY}"}`, HEXKEY],
  [`Authorization: ${TOK}`, TOK],
  [`Cookie: sid=${TOK}; theme=dark`, TOK],
  [`Set-Cookie: session=abc.def; HttpOnly`, "abc.def"],
  [`curl -b "sid=${TOK}" https://h.io`, TOK],
  [`curl -u admin:${PW} https://h.io`, PW],
  [`echo ${PW} | docker login -u bob --password-stdin`, PW],
  [`password: |\n    ${PW}\nport: 1`, PW],
  [`SMTP_PASS="abcd efgh ijkl"`, "efgh"],
  [`sshpass -p ${PW} ssh h`, PW],
  [`mysql -h db -uroot -p${PW} app`, PW],
  [`machine h.io login bob password ${PW}`, PW],
  [`postgres://app:${PW}@db:5432/x`, PW],
  [`DATABASE_URL=postgres://app:${j("p@ss", "w0rd")}@db/x`, "ss" + "w0rd"],
  [`mongodb+srv://u:letmein@c.mongodb.net/x`, "letmein"],
  [`redis://:${PW}@cache:6379`, PW],
  [`postgres://u:${j("a/b", "c9")}@db/x`, "a/bc9"],
  [`https://${TOK}@git.h.io/r.git`, TOK],
  [`https://x.blob.core.windows.net/c?sv=1&sig=${TOK}%3D`, TOK],
];

describe("values that a name or a place gives away", () => {
  for (const [text, secret] of NAMED) {
    test(JSON.stringify(text).slice(0, 60), () => {
      expect(text).toContain(secret);
      expect(clean(text)).not.toContain(secret);
      expect(clean(text)).toContain("[removed: ");
    });
  }

  test("what surrounds the secret stays", () => {
    expect(clean(`http://a:${PW}@h/x,http://b:${j("hunt", "er2")}@h/y`)).toBe("http://a:[removed: password]@h/x,http://b:[removed: password]@h/y");
    expect(clean(`postgres://app:${PW}@db:5432/x`)).toBe("postgres://app:[removed: password]@db:5432/x");
    expect(clean(`DB_HOST=db\nDB_PASSWORD=${PW}\nDB_PORT=5432`)).toBe("DB_HOST=db\nDB_PASSWORD=[removed: password]\nDB_PORT=5432");
    expect(clean(`{"user":"bob","password":"${PW}","port":1}`)).toBe('{"user":"bob","password":"[removed: password]","port":1}');
    expect(clean(`curl -H "Authorization: Bearer ${TOK}" https://h.io/v1`)).toBe(
      'curl -H "Authorization: Bearer [removed: authorization header]" https://h.io/v1'
    );
  });
});

describe("personal details", () => {
  const cases: [string, string][] = [
    ["mail bob.smith+x@corp.io now", "mail [removed: email] now"],
    ["Author: Bob <bob@corp.co.uk>", "Author: Bob <[removed: email]>"],
    ["cd /home/alice/app", "cd ~/app"],
    ["/home/alice", "~"],
    ["it is in /Users/alice.", "it is in ~."],
    ["file:///Users/alice/x.ts:3", "file://~/x.ts:3"],
    ["PATH=/bin:/home/alice/bin", "PATH=/bin:~/bin"],
    ['"C:\\\\Users\\\\alice\\\\app"', '"~\\\\app"'],
    ["C:\\Users\\Alice Smith\\app", "~\\app"],
    ["C:/Users/alice/app", "~/app"],
    ["/mnt/c/Users/alice/app", "~/app"],
    ["~/.claude/projects/-Users-alice-code-app/x", "~/.claude/projects/-~-code-app/x"],
    ["a\\n/home/alice/x", "a\\n~/x"],
  ];
  for (const [from, to] of cases) test(from, () => expect(clean(from)).toBe(to));
});

describe("left alone", () => {
  const sha = rnd(40, HEX), sha256 = rnd(64, HEX), uuid = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  const integrity = "sha512-" + b64(rnd(64, HEX));
  const KEEP = [
    `commit ${sha}`, `fixed token handling in ${sha}`, `git show ${sha.slice(0, 7)}`, `session ${uuid}`,
    `the token ${uuid} row`, `"cache_key": "${sha256}"`, `key: ${uuid}`, `sha256:${sha256}`,
    `"integrity": "${integrity}"`, `"js-tokens": ["js-tokens@4.0.0", "", {}, "${integrity}"],`,
    `resolved "https://registry.npmjs.org/js-tokens/-/js-tokens-4.0.0.tgz#${sha}"`,
    `"generate-password": "^1.0.3"`, `registry-auth-token: ^4.0.0`,
    "The token expired, so the password reset email was sent again.", "Token: refreshed", "a secret is needed",
    "password: string", "password?: string;", "token: string | null", "def login(user: str, password: str) -> Token:",
    "password: SecretStr", "token: Option<String>", "interface A { password: string; token: string }",
    'os.environ["API_KEY"]', 'api_key=os.environ["API_KEY"]', 'os.getenv("API_KEY")', "apiKey: process.env.OPENAI_API_KEY,",
    "API_KEY=${API_KEY}", "API_KEY=$API_KEY", "token: ${{ secrets.GITHUB_TOKEN }}", "password: {{ vault_password }}",
    "password = var.db_password", "Authorization: Bearer <your-token>", "Authorization: Bearer $TOKEN",
    "`Authorization: Bearer ${token}`", "Authorization: Bearer YOUR_TOKEN", "--token <your-token>", "API_KEY=your-api-key-here",
    "API_KEY=", 'password: ""', "password: ********", "sk-...", "api_key=xxxxxxxxxxxx",
    "max_tokens=4096", "max_tokens: 200000", '"total_tokens": 1234567', "token_count = 128000", "tokenizer = load('cl100k_base')",
    "const token = await getToken(user);", "token = tokens[0]", "password = args.password", "login(user, password=password)",
    "token = line.split()[1]", "return self.token", "function validatePassword(password) {", "redactAssignments(token, key)",
    "hashPassword2(password)", "if (!password) throw new Error('password is required')", 'placeholder="Enter your password"',
    'type="password"', '{"password": "Password", "token": "Token"}', 'secretName: "db-credentials"', "secretKeyRef:\n  name: db",
    'secret: "DB_PASSWORD"', "id-token: write", "secrets: inherit", 'keys: ["a", "b"]', "key = row1", "key: value",
    `data-testid="${b64("node:12345")}"`, `"id": "${b64("cursor:v2:98765")}"`, `<Row key="${b64("row:12")}">`,
    'public_key = "abc"', "docker run -u 1000:1000 img", "date -u +%Y-%m-%dT%H:%M:%SZ", "git@github.com:org/repo.git",
    "http://localhost:3000/@scope/pkg", "https://h.io:8080/a@b", "postgres://localhost:5432/app", "postgres://user:password@localhost/app",
    "postgres://${USER}:${PASS}@db/app",
    "Co-Authored-By: Claude <noreply@anthropic.com>", "bob@users.noreply.github.com", "user@example.com", "a@test.example.org",
    "lodash@4.17.21", "@types/node@20.1.0", "logo@2x.png", "@app.route('/x')", "a@b", "pkg@1.0.0-beta.rc",
    "/usr/local/bin", "app/home/page.tsx", "src/Users/list.ts", "https://x.com/home/feed", "/Users/Shared/x", "GET /home/dashboard",
    "/home/$USER/x", "/home/<user>/x", "task-list-item-with-a-long-name-for-css", "disk-usage-report-2024-01-02-final",
    "npm_config_registry", "PWD=/srv/app", "the password flag: use --password to set it", "eyJ is how a JWT starts",
    "AKIA", "`ghp_` tokens", "Cookie: string", "press any key 3 times", "keyboard shortcuts", "author: bob",
  ];
  for (const text of KEEP) test(JSON.stringify(text).slice(0, 70), () => expect(redact(text)).toEqual({ text, found: [] }));
});

describe("behaviour as a whole", () => {
  const everything = [...KEYS.map((k) => k[1]), ...NAMED.map((n) => n[0]), [BEGIN, ...pemLines, END].join("\n"), "/home/alice/x bob@corp.io"];

  test("a second pass changes nothing", () => {
    for (const sep of ["\n", " ", ", ", "\\n", '", "', ""]) {
      const once = clean(everything.join(sep));
      expect(redact(once)).toEqual({ text: once, found: [] });
    }
  });

  test("a second pass changes nothing on random mixtures", () => {
    const parts = [...everything, "password", "token", " ", "=", ":", '"', "\n", "--", "@", "/", "is", "\\", "[", "]", "key"];
    for (let i = 0; i < 3000; i++) {
      const text = Array.from({ length: 8 }, () => parts[parseInt(rnd(6, HEX), 16) % parts.length]).join(i % 2 ? " " : "");
      const once = clean(text);
      expect(clean(once)).toBe(once);
    }
  });

  test("empty input", () => expect(redact("")).toEqual({ text: "", found: [] }));

  test("hostile input stays linear", () => {
    const size = 1 << 18;
    for (const unit of [
      "a", "key", "token=", 'password:"', "password ", BEGIN, END, "eyJ", "eyJaaaaaaaa.", "://a:", "a@", "a@b.c.", "/home/",
      "-", "\\", " ", 'token="\\', "<password>", "cookie: a=", "curl -b ", "mysql ", "machine a login b ", "C:\\Users\\a ", "xoxb-",
    ]) {
      const text = unit.repeat(Math.ceil(size / unit.length));
      const start = performance.now();
      redact(text);
      // Typically well under 100 ms; the limit only has to catch quadratic behaviour on a slow CI machine
      expect(performance.now() - start).toBeLessThan(3000);
    }
  });
});

// =============================================================================
// End to end: nothing secret reaches a shared file
// =============================================================================

describe("sharing", () => {
  let db: Database;
  let dir: string;
  const secrets = [
    ...KEYS.filter(([n]) => !/webhook/.test(n) || n === "stripe webhook").map((k) => k[1]),
    PW, TOK, HEXKEY, pemLines[2], "bob.smith@corp.io", "/home/alice", "/Users/alice",
  ];

  const expectClean = (text: string, where: string) => {
    for (const s of secrets) if (text.includes(s) || text.toLowerCase().includes(s.toLowerCase())) throw new Error(`${where} contains ${s}`);
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "smriti-redact-"));
    db = await initSmriti(":memory:");
    upsertProject(db, "app", "/home/alice/app");
    const title = `deploy with ${KEYS[0][1]} for bob.smith@corp.io`;
    const add = (role: string, content: string) => addMessage(db, "s1", role, content, { title });
    await add("user", `Deploy with ${KEYS[6][1]} from /home/alice/app please\nask bob.smith@corp.io`);
    await add("assistant", "Here is the environment file that the deployment reads:\n" + KEYS.map((k) => `- ${k[1]}`).join("\n"));
    await add("user", `DB_PASSWORD=${PW}\nAPI_KEY=${HEXKEY}\n${[BEGIN, ...pemLines].join("\n")}`);
    await add("assistant", `Done. The root cause was a wrong port, not Authorization: Bearer ${TOK}. See /Users/alice/notes.md`);
    db.prepare("UPDATE memory_sessions SET summary = ? WHERE id = 's1'").run(`used ${KEYS[9][1]}`);
    upsertSessionMeta(db, "s1", "claude-code", "app");
    db.prepare("INSERT INTO smriti_categories (id, name, description) VALUES ('ops', 'Ops', ?)").run(`ask bob.smith@corp.io, ${PW} is not it, password=${PW}`);
    resolveEntity(db, "Postgres");
    resolveEntity(db, KEYS[6][1]);
  });

  afterAll(async () => {
    await closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  test("no written file, name or result holds a secret", async () => {
    // PW stands bare in one place above, where nothing can tell it is a password
    db.prepare("UPDATE smriti_categories SET description = ? WHERE id = 'ops'").run(`ask bob.smith@corp.io, password=${PW}`);
    const outputDir = join(dir, ".smriti");
    const result = await shareKnowledge(db, { outputDir, author: "bob.smith@corp.io", reflect: false });
    expect(result.errors).toEqual([]);
    expect(result.filesCreated).toBe(1);

    const files = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: outputDir, dot: true }));
    expect(files.filter((f) => f.endsWith(".md")).length).toBe(2);
    expect(files).toContain("index.json");
    expect(files).toContain("config.json");
    for (const f of files) {
      expectClean(f, "file name");
      expectClean(readFileSync(join(outputDir, f), "utf-8"), f);
    }
    const doc = readFileSync(join(outputDir, files.find((f) => f.startsWith("knowledge"))!), "utf-8");
    expect(doc).toContain("The root cause was a wrong port");
    expect(doc).toContain("~/app");
    expect(doc).toContain("author: bob.smith");
    const config = JSON.parse(readFileSync(join(outputDir, "config.json"), "utf-8"));
    expect(config.entities.map((e: any) => e.id)).toEqual(["postgres"]);

    expect(result.removed.find((r) => r.kind === "private key")?.count).toBe(1);
    expect(formatShareResult(result)).toContain("Secrets and personal details removed: ");
  });

  test("a generated document is clean even if the model is not", async () => {
    const original = globalThis.fetch;
    let prompt = "";
    globalThis.fetch = (async (_url: any, init: any) => {
      prompt += init?.body ?? "";
      return new Response(JSON.stringify({ response: `Use ${KEYS[6][1]}`, message: { content: `Use ${KEYS[6][1]}` } }));
    }) as any;
    try {
      const unit = {
        id: "u1", topic: `Rotate ${KEYS[0][1]}`, category: "bug/fix", relevance: 9, entities: [KEYS[9][1]],
        files: ["/home/alice/x.ts"], plainText: `password=${PW}`, lineRanges: [],
      };
      const doc = await generateDocument(unit, unit.topic, { model: "test" });
      expect(prompt.length).toBeGreaterThan(0);
      expectClean(prompt, "prompt");
      expectClean(JSON.stringify(doc), "document");
    } finally {
      globalThis.fetch = original;
    }
  });

  test("secrets in a teammate's files are removed on import", async () => {
    const input = join(dir, "theirs");
    mkdirSync(join(input, "knowledge", "x"), { recursive: true });
    writeFileSync(
      join(input, "knowledge", "x", "note.md"),
      `---\nid: theirs-1\npipeline: segmented\n---\n# Key ${KEYS[0][1]}\n\nRun it from /home/alice with DB_PASSWORD=${PW}\n`
    );
    writeFileSync(
      join(input, "config.json"),
      JSON.stringify({ version: 2, categories: [{ id: "theirs", name: "T", description: `token ${KEYS[6][1]}` }] })
    );
    const result = await syncTeamKnowledge(db, { inputDir: input });
    expect(result.errors).toEqual([]);
    expect(result.imported).toBe(1);
    const stored = JSON.stringify([
      db.prepare("SELECT content FROM memory_messages WHERE session_id = 'theirs-1'").all(),
      db.prepare("SELECT title FROM memory_sessions WHERE id = 'theirs-1'").all(),
      db.prepare("SELECT * FROM smriti_categories WHERE id = 'theirs'").all(),
    ]);
    expect(stored).toContain("[removed: aws key]");
    expectClean(stored, "database");
    expect(result.removed.length).toBeGreaterThan(0);
    // Same file again: recognised, not imported twice
    expect((await syncTeamKnowledge(db, { inputDir: input })).imported).toBe(0);
  });
});
