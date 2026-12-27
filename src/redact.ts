/**
 * redact.ts - Remove secrets and personal details from text before it is shared.
 *
 * Runs on agent transcripts, so it must cope with code, logs, JSON inside
 * JSON, `cat -n` output and cut-off snippets. No imports and linear time: it
 * also runs in hooks. Every unbounded pattern either starts at a boundary or
 * consumes what it scans; everything else has a length cap.
 *
 * Each secret becomes a marker such as `[removed: aws key]`. Markers are never
 * matched again, so redact(redact(x)) === redact(x).
 */

export type Found = { kind: string; count: number }[];

// =============================================================================
// Known formats
// =============================================================================

/** Token start: not inside a word, but directly after an escaped \n, \r or \t is fine. */
const B = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))`;
/** Same, for base64url alphabets where "-" is also part of the word. */
const BD = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\[nrt]))`;

type Rule = {
  kind: string;
  /** Cheap literals; the pattern only runs if one of them is present. "" means always. */
  hints: string[];
  re: RegExp;
  /** Extra check on the match; false keeps the text. */
  ok?: (m: string) => boolean;
};

const rule = (kind: string, hints: string | string[], src: string, ok?: Rule["ok"]): Rule => ({
  kind,
  hints: typeof hints === "string" ? [hints] : hints,
  re: new RegExp(src, "g"),
  ok,
});

const RULES: Rule[] = [
  rule("aws key", ["AKIA", "ASIA", "ABIA", "ACCA"], B + "A(?:KIA|SIA|BIA|CCA)[A-Z0-9]{16}"),
  rule("aws key", "ABSK", B + "ABSK[A-Za-z0-9+/]{60,}={0,2}"),
  rule("google key", "AIza", "AIza[\\w-]{30,}"),
  rule("google key", "AQ.", BD + "AQ\\.[\\w-]{30,}"),
  rule("google token", "ya29.", "ya29\\.[\\w.-]{20,}"),
  rule("google token", "1//0", "(?<![\\w/])1//0[\\w-]{30,}"),
  rule("google secret", "GOCSPX-", "GOCSPX-[\\w-]{20,}"),
  rule("azure secret", ["7Q~", "8Q~"], "(?:(?<![\\w~.-])|(?<=\\\\[nrt]))[\\w~.-]{3}[78]Q~[\\w~.-]{30,40}"),
  rule("azure key", "JQQJ9", B + "[A-Za-z0-9]{40,60}JQQJ9[A-Za-z0-9]{20,}={0,2}"),
  rule("github token", ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], "gh[pousr]_[A-Za-z0-9][\\w.-]{18,}[A-Za-z0-9]"),
  rule("github token", "github_pat_", "github_pat_[A-Za-z0-9_]{20,}"),
  rule("gitlab token", "gl", "gl(?:pat|dt|rt|rtr|cbt|ptt|ft|soat|imt|agent|oas|ffct|wt)-[\\w-]{20,}(?:\\.[\\w-]{1,20}){0,3}"),
  rule("gitlab token", "GR1348941", "GR1348941[\\w-]{20,}"),
  rule("slack token", ["xox", "xapp-"], "(?:xox[a-z](?:\\.xox[a-z])?|xapp)-[\\w-]{10,}"),
  rule("slack webhook", "hooks.slack.com/", "hooks\\.slack\\.com/(?:services|workflows|triggers)/[\\w/-]{10,}"),
  rule("stripe key", ["k_live_", "k_test_"], "[sr]k_(?:live|test)_[A-Za-z0-9]{10,}"),
  rule("webhook secret", "whsec_", "whsec_[A-Za-z0-9+/=]{16,}"),
  rule("anthropic key", "sk-ant-", "sk-ant-[\\w-]{16,}"),
  rule("openrouter key", "sk-or-", BD + "sk-or-[\\w-]{20,}"),
  rule("openai key", "sk-", BD + "sk-(?:proj|svcacct|admin|None)-[\\w-]{20,}"),
  rule("api key", "sk-", BD + "sk-[\\w-]{20,}", (m) => isRandom(m.slice(3), 16) || /[A-Za-z0-9]{32}/.test(m)),
  rule("openai key", "sess-", BD + "sess-[A-Za-z0-9]{40}"),
  rule("npm token", "npm_", B + "npm_[A-Za-z0-9]{30,}"),
  rule("pypi token", "pypi-", "pypi-[\\w-]{50,}"),
  rule("pypi token", "pypi-AgE", "pypi-AgE[\\w-]{16,}"),
  rule("hugging face token", "hf_", B + "hf_[A-Za-z0-9]{30,}"),
  rule("hugging face token", "api_org_", B + "api_org_[A-Za-z0-9]{30,}"),
  rule("sendgrid key", "SG.", BD + "SG\\.[\\w-]{16,32}\\.[\\w-]{16,64}"),
  rule("twilio key", "SK", B + "SK[0-9a-f]{32}(?![0-9a-zA-Z])"),
  rule("telegram token", ":AA", "(?<![0-9])[0-9]{8,10}:AA[\\w-]{30,}"),
  rule("discord webhook", "/api/webhooks/", "/api/webhooks/[0-9]{8,}/[\\w-]{20,}"),
  rule("discord token", "mfa.", BD + "mfa\\.[\\w-]{60,}"),
  rule("discord token", "", "(?:(?<![\\w.-])|(?<=\\\\[nrt]))[MNO][\\w-]{22,27}\\.[\\w-]{6,7}\\.[\\w-]{27,40}(?![\\w-])", (m) => isRandom(m, 40)),
  rule("teams webhook", "webhook.office.com/", "webhook\\.office\\.com/[^\\s\"'<>\\\\]{20,}"),
  rule("zapier webhook", "hooks.zapier.com/", "hooks\\.zapier\\.com/hooks/[\\w/-]{8,}"),
  rule("digitalocean token", "_v1_", "do[opr]_v1_[a-f0-9]{40,}"),
  rule("supabase key", ["sbp_", "sb_secret_"], B + "(?:sbp_(?:v0_)?[a-f0-9]{40}|sb_secret_[\\w-]{16,})"),
  rule("vercel token", ["vcp_", "vci_", "vca_", "vcr_", "vck_"], B + "vc[piark]_[A-Za-z0-9]{24,}"),
  rule("vercel token", "vercel_blob_rw_", "vercel_blob_rw_\\w{20,}"),
  rule("linear key", "lin_", B + "lin_(?:api|oauth|wh)_[A-Za-z0-9]{20,}"),
  rule("databricks token", ["dapi", "dose", "dkea"], B + "(?:dapi|dose|dkea)[a-f0-9]{32}(?:-[0-9]+)?"),
  rule("shopify token", "shp", B + "shp(?:at|ca|pa|ss|tka)_[A-Fa-f0-9]{32}"),
  rule("square token", ["sq0", "EAAA"], B + "(?:sq0[a-z]{3}-[\\w-]{22,}|EAAA[\\w-]{50,})"),
  rule("facebook token", "EAA", B + "EAA[A-Za-z0-9]{80,}"),
  rule("mailgun key", "key-", BD + "key-[0-9a-f]{32}(?![0-9a-zA-Z])"),
  rule("mailchimp key", "-us", B + "[0-9a-f]{32}-us[0-9]{1,2}(?![0-9a-zA-Z])"),
  rule("notion token", ["ntn_", "secret_"], B + "(?:ntn_[A-Za-z0-9]{40,}|secret_[A-Za-z0-9]{43})"),
  rule("airtable token", "pat", B + "pat[A-Za-z0-9]{14}\\.[a-f0-9]{64}"),
  rule("figma token", "fig", B + "fig(?:d|u|dr|ur|oh|or|o)_[\\w-]{30,}"),
  rule("grafana token", ["glsa_", "glc_"], B + "(?:glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8}|glc_[A-Za-z0-9+/]{32,}={0,2})"),
  rule("sentry token", "sntry", B + "sntry[su]_[A-Za-z0-9+/=_-]{40,}"),
  rule("new relic key", ["NRAK-", "NRJS-", "NRII-"], B + "NR(?:AK|JS|II)-[\\w-]{19,}"),
  rule("dropbox token", "sl.", BD + "sl\\.(?:u\\.)?[\\w-]{100,}"),
  rule("atlassian token", ["ATATT3", "ATCTT3", "ATBB", "ATSTT3"], B + "(?:AT(?:ATT|CTT|STT)3[\\w=-]{50,}|ATBB[A-Za-z0-9]{28,})"),
  rule("postman key", "PMAK-", B + "PMAK-[a-f0-9]{24}-[a-f0-9]{34}"),
  rule("doppler token", "dp.", BD + "dp\\.(?:pt|st|ct|sa|scim|audit)\\.[\\w.-]{30,}"),
  rule("pulumi token", "pul-", BD + "pul-[a-f0-9]{40}"),
  rule("terraform token", ".atlasv1.", BD + "[A-Za-z0-9]{14}\\.atlasv1\\.[\\w-]{40,}"),
  rule("vault token", ["hvs.", "hvb.", "hvr."], BD + "hv[sbr]\\.[\\w-]{20,}"),
  rule("heroku key", "HRKU-", B + "HRKU-[\\w-]{30,}"),
  rule("planetscale token", "pscale_", B + "pscale_(?:tkn|pw|oauth)_[\\w.=-]{20,}"),
  rule("fly token", ["fo1_", "fm1", "fm2_"], B + "(?:fo1_[\\w-]{30,}|fm[12][ar]?_[A-Za-z0-9+/=,_-]{50,})"),
  rule("groq key", "gsk_", B + "gsk_[A-Za-z0-9]{30,}"),
  rule("xai key", "xai-", BD + "xai-[A-Za-z0-9]{40,}"),
  rule("perplexity key", "pplx-", BD + "pplx-[A-Za-z0-9]{30,}"),
  rule("replicate token", "r8_", B + "r8_[A-Za-z0-9]{30,}"),
  rule("resend key", "re_", B + "re_[A-Za-z0-9]{6,12}_[A-Za-z0-9]{18,}"),
  rule("docker token", "dckr_", B + "dckr_[a-z]{3}_[\\w-]{20,}"),
  rule("rubygems key", "rubygems_", B + "rubygems_[a-f0-9]{48}"),
  rule("buildkite token", "bk", B + "bk[a-z]{2}_[A-Za-z0-9]{40}"),
  rule("circleci token", ["CCIPAT_", "CCIPRJ_"], B + "CCIP(?:AT|RJ)_[\\w-]{30,}"),
  rule("tailscale key", "tskey-", BD + "tskey-[a-z]+-[\\w-]{16,}"),
  rule("age key", "AGE-SECRET-KEY-", "AGE-SECRET-KEY-(?:PQ-)?1[A-Z0-9]{40,}"),
  rule("1password token", "ops_eyJ", B + "ops_eyJ[A-Za-z0-9+/=_-]{40,}"),
  rule("contentful token", "CFPAT-", B + "CFPAT-[\\w-]{40,}"),
  rule("nvidia key", "nvapi-", BD + "nvapi-[\\w-]{40,}"),
  rule("langsmith key", "lsv2_", B + "lsv2_(?:pt|sk)_[a-f0-9]{32}(?:_[a-f0-9]{10})?"),
  rule("tavily key", "tvly-", BD + "tvly-[\\w-]{20,}"),
  rule("neon key", "napi_", B + "napi_[a-z0-9]{40,}"),
  rule("mapbox token", "sk.eyJ", BD + "sk\\.eyJ[\\w-]{20,}\\.[\\w-]{10,}"),
  rule("nuget key", "oy2", B + "oy2[a-z0-9]{43}(?![a-z0-9])"),
  rule("artifactory key", "AKCp", B + "AKCp[A-Za-z0-9]{60,}"),
  rule("typeform token", "tfp_", B + "tfp_[\\w.-]{40,}"),
  rule("firebase key", ":APA91b", "(?:(?<![\\w-])AAAA[\\w-]{7})?:APA91b[\\w-]{60,}"),
  rule("jwt", "eyJ", BD + "eyJ[\\w-]{5,}\\.(?:eyJ[\\w-]{5,}(?:\\.[\\w-]*)?|[\\w-]*(?:\\.[\\w-]+){1,3})"),
  rule("signature", ["sig=", "ignature="], "(?<=[?&;](?:sig|signature|Signature|X-Amz-Signature|X-Goog-Signature)=)[\\w%+/=-]{20,}"),
  rule("password", "machine ", "(?<=\\bmachine[ \\t]+[^\\s]{1,200}\\s+login\\s+[^\\s]{1,200}\\s+password\\s+)[^\\s\\[]\\S*"),
  rule("password", "--password-stdin", "(?<=\\becho +(?:-n +)?[\"']?)[^\\s\"'$\\[-][^\\s\"']*(?=[\"']? *\\|[^\\n|]{0,200}--password-stdin)"),
  rule("password", "sshpass", "(?<=\\bsshpass +-p *[\"']?)[^\\s\"'$\\[{<][^\\s\"']*"),
  rule("password", ["mysql", "mariadb"], "(?<=\\b(?:mysql|mysqldump|mysqladmin|mariadb)\\b[^\\n|;]{0,200} -p)[^\\s\"'$\\[{<][^\\s\"']*", (m) => !/^(?:ort|rotocol)\b/.test(m)),
];

/**
 * One pass that finds which hints occur, much cheaper than one search each.
 * Zero-width, so overlapping hints are all seen; longest first, so a rule
 * applies when any found hint starts with one of its own.
 */
const HINTS = new RegExp(
  "(?=(" +
    [...new Set(RULES.flatMap((r) => r.hints))]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)
      .map((h) => h.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"))
      .join("|") +
    "))",
  "g"
);

function activeRules(text: string): Rule[] {
  const seen = new Set<string>();
  HINTS.lastIndex = 0;
  for (let m = HINTS.exec(text); m; m = HINTS.exec(text)) {
    seen.add(m[1]);
    HINTS.lastIndex++;
  }
  const found = [...seen];
  return RULES.filter((r) => r.hints.some((h) => !h || found.some((f) => f.startsWith(h))));
}

// =============================================================================
// Shape of a value
// =============================================================================

const charClass = (c: number) =>
  c >= 97 && c <= 122 ? 1 : c >= 65 && c <= 90 ? 2 : c >= 48 && c <= 57 ? 3 : 0;

/**
 * Generated-looking rather than written: has a digit, and jumps between lower
 * case, upper case and digits far more often than camelCase or slugs do.
 */
function isRandom(s: string, min: number): boolean {
  if (s.length < min) return false;
  const v = s.length > 256 ? s.slice(0, 256) : s;
  if (!/[0-9]/.test(v)) return false;
  let jumps = 0, prev = 0;
  const seen = new Set<number>();
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if (code <= 32 || code > 126) return false;
    const k = charClass(code);
    if (i && k && prev && k !== prev) jumps++;
    if (k) prev = k;
    seen.add(code);
  }
  return jumps >= v.length * 0.25 && seen.size >= Math.min(8, v.length / 2);
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Things that look random but are public identifiers. */
const isHash = (v: string) =>
  UUID.test(v) || /^(?:0x)?[0-9a-f]+$/i.test(v) || /^(?:sha\d+|md5|blake\w+|h1|go\.sum)[-:]/i.test(v);

/** Types, literals and variable names that follow "password:" in ordinary code and prose. */
const PLAIN = new Set(
  ("string str String text varchar char bytes buffer boolean bool number int integer float object any unknown never void " +
    "null none nil undefined true false yes no on off empty blank optional required missing invalid valid incorrect wrong " +
    "expired disabled enabled hidden masked set unset default value input field param params parameter argument option flag " +
    "hash hashed bcrypt argon2 plain plaintext raw data body user self this config env stdin file prompt secret password " +
    "passwd pwd pass token key apikey credentials auth bearer basic digest oauth oauth2 jwt cookie session inherit read write " +
    "admin-only is and or to for in with the from as must should will can that which it a an not if when todo tbd n/a " +
    "secretstr noreply github gitlab static dynamic random generated refreshed rotated reset changed updated removed " +
    "test type name id label new old ok pw email username header query").toLowerCase().split(" ")
);

const SECRET_WORD = /pass|pwd|secret|token|key|credential|auth/i;
const PLACEHOLDER =
  /(?:^|[^a-z])(?:your|example|placeholder|change[-_ ]?me|redacted|dummy|replace[-_ ]?(?:me|with|this)|insert|omitted|masked)(?:[^a-z]|$)/i;

/** Points at a secret held elsewhere, or stands in for one. */
function isReference(v: string): boolean {
  return (
    v.includes("[removed:") ||
    v.includes("${") || v.includes("{{") || v.includes("$(") || v.includes("<%") ||
    /^\$(?:env:)?[A-Za-z_]\w*$/.test(v) ||
    /^%\w+%$/.test(v) ||
    /^<[^>]*>?$/.test(v) ||
    /^[xX*.•#_\-?]+$/.test(v) || /\*{4}|\.\.\.$|…/.test(v) || /^x{4}/i.test(v) ||
    /^(?:process\.env|import\.meta|os\.environ|os\.getenv|ENV\[|Deno\.env|Bun\.env|env\.|secrets\.|vars\.|var\.|local\.|vault:|op:\/\/|ssm:|arn:|file:|projects\/)/.test(v) ||
    /^[a-z][a-z0-9+.-]{0,30}:\/\//i.test(v) ||
    (/^(?:~|\.{1,2})?(?:\/[\w.@-]+)+\/?$/.test(v) && !isRandom(v, 16)) ||
    (v.length < 60 && PLACEHOLDER.test(v))
  );
}

// =============================================================================
// Names that say "secret"
// =============================================================================

/** 0 not a secret, 1 weak hint, 2 token or key, 3 password or secret. */
type Strength = 0 | 1 | 2 | 3;

const KEY_OWNERS = new Set(
  ("api secret private access auth encryption encrypt decryption signing sign master service account shared license deploy " +
    "admin consumer app application integration webhook server storage hmac aes subscription role").split(" ")
);
const QUALIFIERS = new Set(
  "prod production dev development staging stage test testing local base value val current old new live primary secondary backup default encoded b base raw str string plain text key".split(" ")
);
const PASS_OWNERS = new Set("db database user smtp mail email root admin mysql pg postgres redis ftp ssh sudo app login".split(" "));

function wordStrength(w: string, prev: string, last: boolean): Strength {
  if (/(?:password|passwd|passphrase|passcode|secret)$/.test(w) || w === "pwd" || w === "pw") return 3;
  if (/token$/.test(w) || w === "jwt") return 2;
  if (/^(?:api|secret|private|access|auth|account|encryption|signing|master)key$/.test(w)) return 2;
  if (w === "key" && KEY_OWNERS.has(prev)) return 2;
  if (w === "pass" && last) return PASS_OWNERS.has(prev) ? 3 : 2;
  return 0;
}

function nameStrength(name: string): Strength {
  if (name === "PWD" || name === "OLDPWD") return 0; // working directory
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  let best: Strength = 0;
  for (let i = 0; i < words.length; i++) {
    const s = wordStrength(words[i], words[i - 1] ?? "", i === words.length - 1);
    if (!s) continue;
    // "token_count", "secret_name": a word after it that is not a mere qualifier changes the meaning.
    const strong = words.slice(i + 1).every((w) => QUALIFIERS.has(w) || wordStrength(w, "", true));
    best = Math.max(best, strong ? s : 1) as Strength;
  }
  if (best) return best;
  const last = words[words.length - 1] ?? "";
  if (words[words.length - 2] === "public" || words.includes("publishable")) return 0;
  return /^(?:key|keys|auth|credentials?|cookie|signature|tokens|secrets|passwords)$/.test(last) ? 1 : 0;
}

const kindOf = (name: string, s: Strength): string => {
  const n = name.toLowerCase();
  if (/pass|pwd|\bpw\b/.test(n)) return "password";
  if (/token|jwt/.test(n)) return "token";
  if (/secret/.test(n)) return "secret";
  if (/key/.test(n)) return "api key";
  return s === 3 ? "password" : "secret";
};

/** How the value was written. */
type Form = {
  quoted: boolean;
  /** Certainly data, not a variable name: NAME=value, --flag value, ?name=value, a whole YAML line. */
  literal: boolean;
  /** Same, and the name is upper case, as in .env files. */
  env: boolean;
};

const STOPWORD = /\b(?:must|be|is|are|the|your|you|enter|required|invalid|to|a|an|of|for|not|and|or|with|please|cannot|can|should|at|least|this|new|does|do|was|has|if)\b/i;

function isSecretValue(v: string, name: string, s: Strength, form: Form): boolean {
  if (v.length < 4 || isReference(v)) return false;
  if (s === 1) return (form.quoted || form.literal) && /^[\w+/=~.-]+$/.test(v) && isRandom(v, 20) && !isHash(v) && !/\.\w{2,4}$|\/.*\//.test(v);

  const lower = v.toLowerCase();
  if (PLAIN.has(lower)) return false;
  const squash = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  const sq = squash(v);
  if (sq && squash(name).endsWith(sq)) return false;
  // An environment variable's name, e.g. secret: "DB_PASSWORD"
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v) && SECRET_WORD.test(v)) return false;

  // "generate-password": "^1.0.3"
  if (/^[\^~<>=v]*\d+(?:\.[\dx]+)+(?:-[\w.]+)?$/.test(v)) return false;

  const digit = /[0-9]/.test(v), letter = /[A-Za-z]/.test(v);
  const certain = form.quoted || form.literal;

  if (/\s/.test(v)) {
    if (s === 3 && form.quoted && !/[a-z]/.test(name)) return true;
    // A passphrase, or a sentence about one?
    return s === 3 && form.quoted && v.length <= 200 && !STOPWORD.test(v) && !SECRET_WORD.test(v) && /^\S+(?: \S+){3,}$/.test(v);
  }

  if (s === 3) {
    if (!certain) {
      return (
        digit && letter && v.length >= 6 && !SECRET_WORD.test(v) &&
        !/^(?:sha|md5|base|utf|bcrypt|argon|pbkdf|scrypt|aes|rsa|oauth|v\d)/i.test(v) &&
        /^[^()[\]{}<>]+$/.test(v) && !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(v)
      );
    }
    if (form.env) return true;
    // newPassword, passwordInput, current-password: identifiers and labels
    if (!digit && /^[A-Za-z]+(?:[-_.][A-Za-z]+)*$/.test(v) && /pass|pwd/i.test(v)) return false;
    // self.password, config.db.secret as an unquoted argument
    if (!form.quoted && /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(v)) return false;
    return true;
  }

  // Tokens and keys are generated, so plain words are names, not values.
  if (!certain) return isRandom(v, 16) && /\d.*\d/.test(v);
  if (!letter) return digit && v.length >= 6;
  if (!form.quoted && !form.env && /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(v)) return isRandom(v, 20);
  if (isRandom(v, 8)) return true;
  if (v.length >= 32 && /^[A-Za-z0-9+/=]+$/.test(v) && !SECRET_WORD.test(v)) return true;
  return v.split(/[-_.:/+]/).some((p) => p.length >= 10 && /[0-9]/.test(p) && /[A-Za-z]/.test(p));
}

// =============================================================================
// Assignments: NAME = value, "name": "value", --name value, <name>value</name>
// =============================================================================

const KEYWORD = /pass|pwd|secret|token|key|credential|auth|cookie|jwt|signature|\bpw\b/gi;
/** After the name: closing quote or bracket, optional ?/!, then the separator. */
const SEPARATOR = /(\\*["'`])?\]?[ \t]{0,8}[?!]?(:=|=>|={1,3}|!==?|:)[ \t]{0,8}/y;
/** `: Type = ` between the name and its value. */
const ANNOTATION = /[A-Za-z_][\w.<>|\[\] ]{0,40}?[ \t]?=(?![=>])[ \t]{0,8}/y;
const OPEN_QUOTE = /(?:[rbuf]{1,2}(?=["']))?(\\*)(["'`])/iy;
const LINE_START = /(?:^|\n|\\n)[ \t]*(?:\d+[\t→])?[ \t]*(?:[-+>#][ \t]*){0,2}(?:export |set |ENV |ARG |setx )?["']?$/;
const NEAR = /[ \t]{1,4}(?:(?:is|was|of|to|the|this|with|value|here|using|use|my|for|now|set|as|i|it|looks|like)[ \t:=]{1,3}){0,4}["'`(]{0,2}([\w+/=~.!@#%^&*:-]{6,512})/y;
const OWNER_BEFORE = /\b(?:api|secret|access|private|auth|encryption|signing|master) $/i;
const IS_VALUE = /^[ \t]+(?:is|was|to|set to|is now)[ \t:]+["'`(]{0,2}[^ \t]+$/;

const isNameChar = (c: number) => charClass(c) > 0 || c === 95 || c === 45;
/** How much of an unquoted value is judged; a removed one is followed to its end. */
const LOOK = 256;

/** End of a quoted value: the next quote with the same escaping, on data that may be JSON inside JSON. */
function closingQuote(text: string, from: number, slashes: number, quote: string): number {
  const cap = Math.min(text.length, from + 8192);
  let i = from;
  while (i < cap) {
    const at = text.indexOf(quote, i);
    if (at < 0 || at >= cap) return -1;
    let n = 0;
    while (at - n - 1 >= from && text.charCodeAt(at - n - 1) === 92) n++;
    if (n <= slashes) return at - n;
    i = at + 1;
  }
  return -1;
}

function redactAssignments(text: string, add: (kind: string) => void): string {
  let out = "", copied = 0;
  KEYWORD.lastIndex = 0;
  let hit: RegExpExecArray | null;

  const known = new Map<string, Strength>();

  const remove = (from: number, to: number, kind: string) => {
    out += text.slice(copied, from) + `[removed: ${kind}]`;
    copied = to;
    KEYWORD.lastIndex = to;
    add(kind);
  };

  while ((hit = KEYWORD.exec(text))) {
    let start = hit.index, end = hit.index + hit[0].length;
    while (start > copied && hit.index - start < 96 && isNameChar(text.charCodeAt(start - 1))) start--;
    while (end < text.length && end - hit.index < 96 && isNameChar(text.charCodeAt(end))) end++;
    KEYWORD.lastIndex = end;
    // "\npassword": the n belongs to the escape
    if (text.charCodeAt(start - 1) === 92 && /[nrt]/.test(text[start])) start++;
    let flag = false;
    while (text.charCodeAt(start) === 45) { start++; flag = true; }
    if (start >= end) continue;
    if (text.slice(Math.max(0, start - 40), start).lastIndexOf("[removed: ") > text.slice(Math.max(0, start - 40), start).lastIndexOf("]")) continue;

    const name = text.slice(start, end);
    let strength = known.get(name) ?? nameStrength(name);
    known.set(name, strength);
    // "API key: ..." in prose
    if (strength === 1 && /^key$/i.test(name) && OWNER_BEFORE.test(text.slice(Math.max(0, start - 12), start))) strength = 2;
    if (!strength) continue;
    const kind = kindOf(name, strength);
    const before = text[start - 1] ?? "\n";

    // <password>value</password>
    if (before === "<" && text[end] === ">") {
      const close = end + text.slice(end, end + LOOK).indexOf("</");
      if (close > end) {
        const v = text.slice(end + 1, close);
        if (isSecretValue(v, name, strength, { quoted: true, literal: true, env: false })) remove(end + 1, close, kind);
      }
      continue;
    }

    SEPARATOR.lastIndex = end;
    const sep = SEPARATOR.exec(text);
    let at = -1, cli = false;
    if (sep) {
      at = SEPARATOR.lastIndex;
      if (sep[2] === ":") {
        ANNOTATION.lastIndex = at;
        if (ANNOTATION.exec(text)) at = ANNOTATION.lastIndex;
      }
    } else if (flag && /[ \t]/.test(text[end] ?? "")) {
      at = end + 1;
      cli = true;
    } else if (strength >= 2) {
      // getenv("DB_PASSWORD", "fallback"), .password("value")
      const call = /^(?:\\*["']\s{0,4},\s{0,4}|\()(?=\\*["'])/.exec(text.slice(end, end + 24));
      if (call) {
        const from = end + call[0].length;
        OPEN_QUOTE.lastIndex = from;
        const q = OPEN_QUOTE.exec(text);
        const close = q ? closingQuote(text, OPEN_QUOTE.lastIndex, q[1].length, q[2]) : -1;
        if (q && close > 0) {
          const v = text.slice(OPEN_QUOTE.lastIndex, close);
          if (/[0-9]/.test(v) && isSecretValue(v, name, strength, { quoted: true, literal: false, env: false })) {
            remove(OPEN_QUOTE.lastIndex, close, kind);
          }
        }
        continue;
      }
    }

    if (at < 0) {
      if (strength < 2) continue;
      NEAR.lastIndex = end;
      const near = NEAR.exec(text);
      if (!near) continue;
      const v = near[1].replace(/[.:!]+$/, "");
      const from = NEAR.lastIndex - near[1].length;
      if (isHash(v) || isReference(v) || v.includes("://") || v.includes("@")) continue;
      const told = strength === 3 && IS_VALUE.test(near[0]) && !/-/.test(v) &&
        isSecretValue(v, name, 3, { quoted: false, literal: false, env: false });
      if (told || isRandom(v, 20)) remove(from, from + v.length, kind);
      continue;
    }

    // YAML block: the value is on the next line
    if (sep && (text[at] === "|" || text[at] === ">")) {
      const block = /^[|>][-+]?[ \t]*\n[ \t]+(?=\S)/.exec(text.slice(at, at + 80));
      if (block) at += block[0].length;
    }
    if (text.startsWith("[removed: ", at)) continue;
    OPEN_QUOTE.lastIndex = at;
    const open = OPEN_QUOTE.exec(text);
    if (open) {
      const from = OPEN_QUOTE.lastIndex;
      const close = closingQuote(text, from, open[1].length, open[2]);
      if (close < 0 || (strength < 3 && open[2] !== "`" && text.slice(from, close).includes("\n"))) {
        // Cut off before the closing quote: judge what is there
        const v = /^[^\s"'`\\,;]*/.exec(text.slice(from, from + LOOK))![0];
        if (isSecretValue(v, name, strength, { quoted: true, literal: false, env: false })) remove(from, from + v.length, kind);
        continue;
      }
      if (close - from > 4096) continue;
      const v = text.slice(from, close);
      if (isSecretValue(v, name, strength, { quoted: true, literal: false, env: false })) remove(from, close, kind);
      continue;
    }

    const lineStart = LINE_START.test(
      start < 40 ? text.slice(0, start) : "\u0001" + text.slice(start - 40, start)
    );
    const upper = !/[a-z]/.test(name);
    const tight = !!sep && sep[2] === "=" && text[at - 1] === "=";
    const window = text.slice(at, at + LOOK);
    // At the start of a line a .env value runs to the next blank; inline it also ends at punctuation.
    let v = (lineStart && (tight || upper) ? /^[^\s"'`\\]+/ : /^(?:[^\s"'`\\;&<>)}\]|]|&(?![\w.%-]{0,40}=|[&\s]|$))+/).exec(window)?.[0] ?? "";
    if (/^[([{&*@]/.test(v) || /^[A-Za-z_$][\w$.]*\(/.test(window) || /^[A-Za-z_$][\w$.]*\[/.test(window)) {
      if (!(lineStart && upper && tight) || /^[A-Za-z_$][\w$.]*\(/.test(window)) continue;
    }
    const marker = v.indexOf("[removed:");
    if (marker >= 0) v = v.slice(0, marker);
    if (v.length < LOOK) v = v.replace(/[,;.:]+$/, "");
    if (cli && v.startsWith("-")) continue;
    const eol = /^[ \t]*(?:\r?\n|\\n|\\r|$|#)/.test(window.slice(v.length));
    const env = upper && (tight || (lineStart && sep?.[2] === ":"));
    const literal =
      env || (tight && /[?&;]/.test(before)) || (tight && lineStart && eol) || (cli && /[^a-z]/.test(v)) ||
      (cli && strength === 3) || (flag && tight) || (lineStart && eol && sep?.[2] === ":" && !/[A-Z]/.test(v));
    if (!isSecretValue(v, name, strength, { quoted: false, literal, env })) continue;
    let stop = at + v.length;
    if (v.length >= LOOK) {
      while (stop < text.length && !/[\s"'`\\;&<>]/.test(text[stop])) stop++;
    }
    remove(at, stop, kind);
  }
  return copied ? out + text.slice(copied) : text;
}

// =============================================================================
// Private keys
// =============================================================================

const KEY_BEGIN = /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----|Private-Lines: \d+/g;
const KEY_END = /-----END (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----/g;
/** Line breaks (real or escaped), quotes, diff marks and line numbers between two base64 lines, then one line. */
const KEY_LINE = /(?:\\+[nrt]|[\s"'`,>|]|\+[ \t]*(?=[A-Za-z0-9])|\d{1,5}[\t→])*([A-Za-z0-9+/=]{16,})/y;
const KEY_HEADERS = /(?:(?:\\+[nrt]|[\s"',>|])*(?:Proc-Type|DEK-Info|Version|Comment|Hash): ?[^\n\\]{0,100})*/y;

function redactPrivateKeys(text: string, add: (kind: string) => void): string {
  if (!text.includes("PRIVATE KEY") && !text.includes("Private-Lines")) return text;
  const mark = "[removed: private key]";
  let out = "", copied = 0;
  let m: RegExpExecArray | null;
  KEY_BEGIN.lastIndex = 0;
  let end: RegExpExecArray | null = null, endsDone = false;
  while ((m = KEY_BEGIN.exec(text))) {
    const bodyStart = KEY_BEGIN.lastIndex;
    KEY_HEADERS.lastIndex = bodyStart;
    KEY_HEADERS.exec(text);
    let at = Math.max(bodyStart, KEY_HEADERS.lastIndex), body = false;
    for (;;) {
      KEY_LINE.lastIndex = at;
      if (!KEY_LINE.exec(text)) break;
      at = KEY_LINE.lastIndex;
      body = true;
    }
    if (!endsDone && (!end || end.index < bodyStart)) {
      KEY_END.lastIndex = bodyStart;
      end = KEY_END.exec(text);
      if (!end) endsDone = true;
    }
    // Take everything to END when it is close and holds key material, however it is wrapped.
    if (end && end.index - bodyStart < 16384) {
      const inner = text.slice(bodyStart, end.index);
      if (!inner.includes("-----BEGIN") && (body || /[A-Za-z0-9+/=]{40}/.test(inner))) {
        at = end.index + end[0].length;
        body = true;
      }
    }
    if (!body) continue; // a mention of the header, not a key
    out += text.slice(copied, m.index) + mark;
    copied = at;
    KEY_BEGIN.lastIndex = at;
    add("private key");
  }
  text = copied ? out + text.slice(copied) : text;

  // The tail of a key whose BEGIN was cut off
  out = "";
  copied = 0;
  KEY_END.lastIndex = 0;
  while ((m = KEY_END.exec(text))) {
    let from = m.index;
    const low = Math.max(copied, from - 16384);
    for (;;) {
      const chunk = /(?:^|[\s"'>|]|\\[nrt])([A-Za-z0-9+/=]{4,200})(?:\\+[nrt]|[\s"',+>|])*$/.exec(
        text.slice(Math.max(low, from - 220), from)
      );
      if (!chunk || (from !== m.index && chunk[1].length < 16)) break;
      from -= chunk[0].length - chunk[0].indexOf(chunk[1]);
    }
    if (from === m.index) continue;
    out += text.slice(copied, from) + mark;
    copied = KEY_END.lastIndex;
    add("private key");
  }
  return copied ? out + text.slice(copied) : text;
}

// =============================================================================
// Headers, URLs, emails, home directories
// =============================================================================

const AUTH_HEADER =
  /(authorization\\*["']?\]?[ \t]{0,4}[:=,][ \t]{0,4}\\*["'`]?(?:(?:Bearer|Basic|Token|Digest|Bot|ApiKey|Negotiate|AWS4-HMAC-SHA256|SSWS|GenieKey|key)(?:[ \t]+|=))?)([^\s"'`\\,<>${}()[\]][^\s"'`\\<>${}()[\]]{5,})/gi;
const AUTH_SCHEME = /(?:Bearer|Basic|Token|Digest|Bot|ApiKey|Negotiate|AWS4-HMAC-SHA256|SSWS|GenieKey|key)[ \t=]+$/i;
const BEARER = /(\bBearer[ \t]+)([\w+/=~.-]{12,})/gi;
const COOKIE =
  /(\b(?:set-)?cookie\\*["']?[ \t]{0,4}:[ \t]{0,4}\\*["'`]?)([\w.%-]{1,128}=[^\n"'`\\]{4,})/gi;
const CURL_COOKIE =
  /((?:^|\s)(?:-b|--cookie)[ =])((?:\\*["'])[\w.%-]{1,128}=[^\n"'`\\]{4,}|[\w.%-]{1,128}=[^\s"'`\\]{4,})/g;
const CURL_USER = /((?:^|[\s"'])(?:-u|--user|--proxy-user)[ =]{0,1}\\*["']?)([^\s+%:"'\\$<>/{}\[]{1,128}):([^\s"'\\$<>{}\[]{3,256})/g;

const URL_USER = /:\/\/([^\s:@/"'`<>\\]{0,256})(?::([^\s"'`<>\\/?#]{1,256}))?@(?=[\w\[$.-])/g;
/** Database URLs whose password holds an unencoded slash, which elsewhere would mean a port and a path. */
const DB_URL =
  /((?:sql|postgres|mongodb|\+srv|rediss?|amqps?|mariadb):\/\/[^\s:@/"'`<>\\]{0,256}):(?!\d{2,5}[/?#])((?:(?!:\/\/)[^\s"'`<>\\@]){1,256})@(?=[\w\[$.-])/g;
const PUBLIC_PASS = /^(?:password|passwd|pass|pwd|pw|secret|token)$/i;

function redactUrls(text: string, add: (kind: string) => void): string {
  if (!text.includes("://")) return text;
  const keep = (pass: string) => isReference(pass) || pass.includes("{") || PUBLIC_PASS.test(pass);
  text = text.replace(URL_USER, (all, user: string, pass: string | undefined) => {
    if (pass === undefined) {
      if (isReference(user) || !isRandom(user, 20)) return all;
      add("token");
      return "://[removed: token]@";
    }
    if (keep(pass)) return all;
    add("password");
    return `://${user}:[removed: password]@`;
  });
  return text.replace(DB_URL, (all, head: string, pass: string) => {
    if (keep(pass)) return all;
    add("password");
    return `${head}:[removed: password]@`;
  });
}

const FILE_TLD = /^(?:png|jpe?g|gif|svg|webp|ico|js|mjs|cjs|jsx|ts|tsx|css|scss|json|map|md|py|rb|go|rs|java|html|xml|ya?ml|toml|lock|txt|sh|jar|service|target|timer|socket|mount|slice)$/i;
const EMAIL_LEFT = /[\w.+%-]+$/;
const EMAIL_RIGHT = /@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})\.){1,8}[A-Za-z]{2,24}(?![\w-])/y;

function redactEmails(text: string, add: (kind: string) => void): string {
  let out = "", copied = 0;
  for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
    if (i === 0 || (!charClass(text.charCodeAt(i - 1)) && !/[_+%-]/.test(text[i - 1]))) continue;
    EMAIL_RIGHT.lastIndex = i;
    const right = EMAIL_RIGHT.exec(text);
    if (!right) continue;
    let left = EMAIL_LEFT.exec(text.slice(Math.max(copied, i - 64), i))?.[0] ?? "";
    if (/^[nrt]/.test(left) && text[i - left.length - 1] === "\\") left = left.slice(1);
    left = left.replace(/^[.%+-]+/, "");
    if (!left) continue;
    const from = i - left.length;
    const domain = right[0].slice(1).toLowerCase();
    if (
      /^(?:git|hg|svn|noreply|no-reply|donotreply|do-not-reply)$/i.test(left) || /noreply/i.test(domain) || /noreply$/i.test(left) ||
      /(?:^|\.)(?:example|test|invalid|localhost)(?:\.(?:com|org|net|edu))?$/.test(domain) ||
      /^v?\d+\.\d/.test(domain) || FILE_TLD.test(domain.slice(domain.lastIndexOf(".") + 1)) ||
      text.startsWith("://", from - 3)
    ) continue;
    out += text.slice(copied, from) + "[removed: email]";
    copied = i + right[0].length;
    i = copied - 1;
    add("email");
  }
  return copied ? out + text.slice(copied) : text;
}

/** First path segment of web routes that also start with /home/. */
const ROUTES = /^(?:page|index|dashboard|settings|profile|feed|about|main|layout|components?|hero|banner|widgets?|sections?)$|\.(?:tsx?|jsx?|html?|css|vue|svelte|php|py|md)$/i;
const HOME_UNIX =
  /(?<![\w.~\])}-]|[\w.]\/)((?:\/(?:mnt\/)?[A-Za-z]|\/var|\/export|\/usr|\/System\/Volumes\/Data)?\/(?:home|Users))\/([A-Za-z_][\w.-]*)|(?<=\\[nrt]|-[IL])\/(?:home|Users)\/[A-Za-z_][\w.-]*/g;
const HOME_WINDOWS =
  /(?<![A-Za-z0-9])[A-Za-z]:(\\{1,4}|\/)Users(?:\\{1,4}|\/)(?:[^\\/:*?"<>|\r\n]{1,64}(?=\\|\/)|[^\\/:*?"<>|\s',;)]{1,64})/g;
/** Claude Code names its log folders after the path: projects/-home-alice-code-app */
const HOME_DASHED = /(?<![\w-])-(?:Users|home)-[A-Za-z][\w.]*(?=-)/g;

function redactHomes(text: string, add: (kind: string) => void): string {
  const users = text.includes("Users");
  if (users) {
    text = text.replace(HOME_WINDOWS, (all) => {
      if (/(?:Public|Default|Shared|All Users|%\w+%)$/.test(all) || /[$%{]/.test(all)) return all;
      add("home directory");
      return "~";
    });
  }
  if (users || text.includes("/home/")) {
    text = text.replace(HOME_UNIX, (all, _root, name?: string) => {
      const n = name ?? all.slice(all.lastIndexOf("/") + 1);
      if (/^(?:Shared|Public|Default)$/.test(n) || ROUTES.test(n)) return all;
      add("home directory");
      // "in /home/alice." ends a sentence
      return "~" + (/\.+$/.exec(n)?.[0] ?? "");
    });
  }
  if (users || text.includes("-home-")) {
    text = text.replace(HOME_DASHED, () => (add("home directory"), "-~"));
  }
  return text;
}

// =============================================================================
// Entry points
// =============================================================================

/** Remove secrets, email addresses and home directory names; say what was removed. */
export function redact(text: string): { text: string; found: Found } {
  if (!text) return { text: text ?? "", found: [] };
  const counts = new Map<string, number>();
  const add = (kind: string) => void counts.set(kind, (counts.get(kind) ?? 0) + 1);

  let s = pass(text, add);
  // Removing one secret can uncover another that ran into it. Repeat until stable;
  // on large text, where that costs time, only when a marker does touch a word.
  for (let i = 0; i < 4 && counts.size && (s.length < 65536 || GLUED.test(s)); i++) {
    const next = pass(s, add);
    if (next === s) break;
    s = next;
  }
  return { text: s, found: [...counts].map(([kind, count]) => ({ kind, count })) };
}

const GLUED = /[\w-]\[removed: |\[removed: [\w ]{1,40}\][\w-]/;

function pass(text: string, add: (kind: string) => void): string {
  let s = redactPrivateKeys(text, add);
  for (const r of activeRules(s)) {
    s = s.replace(r.re, (m) => {
      if (r.ok && !r.ok(m)) return m;
      add(r.kind);
      return `[removed: ${r.kind}]`;
    });
  }

  const drop = (kind: string) => (all: string, head: string, value: string) => {
    if (isReference(value) || PLAIN.has(value.toLowerCase())) return all;
    add(kind);
    return `${head}[removed: ${kind}]`;
  };
  s = s.replace(AUTH_HEADER, (all, head: string, value: string) => {
    // Without a scheme ("Authorization: required") only something with a digit is a credential
    if (!AUTH_SCHEME.test(head) && !/[0-9]/.test(value)) return all;
    if (/^[a-z]{1,15}[.:]?$/.test(value)) return all; // "Authorization: Bearer unless ..."
    return drop("authorization header")(all, head, value);
  });
  s = s.replace(BEARER, (all, head: string, value: string) =>
    /[0-9]/.test(value) && !isReference(value) ? drop("bearer token")(all, head, value) : all
  );
  if (/cookie/i.test(s) || s.includes("curl")) {
    s = s.replace(COOKIE, drop("cookie"));
    if (s.includes("curl")) {
      s = s.replace(CURL_COOKIE, (all, head: string, value: string) => {
        const quote = /^\\*["']?/.exec(value)![0];
        return drop("cookie")(all, head + quote, value.slice(quote.length));
      });
    }
  }
  if (s.includes("-u") || s.includes("-user")) {
    s = s.replace(CURL_USER, (all, head: string, user: string, pass: string) => {
      if (/^\d+$/.test(pass) || pass === user || isReference(pass) || PLAIN.has(pass.toLowerCase())) return all;
      add("password");
      return `${head}${user}:[removed: password]`;
    });
  }
  s = redactUrls(s, add);
  s = redactAssignments(s, add);
  s = redactEmails(s, add);
  return redactHomes(s, add);
}

/** Running total over many texts, for one share or sync. */
export function createRedactor() {
  const totals = new Map<string, number>();
  const text = (s: string): string => {
    const r = redact(s);
    for (const f of r.found) totals.set(f.kind, (totals.get(f.kind) ?? 0) + f.count);
    return r.text;
  };
  /** Every string inside a JSON-like value; the structure stays valid. */
  const deep = <T>(value: T): T => {
    if (typeof value === "string") return text(value) as T;
    if (Array.isArray(value)) return value.map(deep) as T;
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v)])) as T;
    }
    return value;
  };
  const found = (): Found => [...totals].map(([kind, count]) => ({ kind, count }));
  return { text, deep, found };
}
