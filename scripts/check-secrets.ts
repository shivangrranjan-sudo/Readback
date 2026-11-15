/**
 * Lightweight secret scanner, used as a pre-commit hook (see .githooks) and in
 * CI alongside gitleaks. Scans staged files (or the files given as arguments)
 * for common credential formats and refuses commits of .env files.
 *
 *   node scripts/check-secrets.ts            # staged files
 *   node scripts/check-secrets.ts --all      # every tracked file
 *   node scripts/check-secrets.ts a.ts b.md  # just these files, as they are on disk
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

const PATTERNS: [string, RegExp][] = [
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
  ["Stripe key", /\b[sr]k_live_[A-Za-z0-9]{20,}\b/],
  ["LLM provider API key", /\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}\b/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["Private key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ["Postgres URL with password", /postgres(?:ql)?:\/\/[^:\s/]+:(?!\$\{|password|readback@)[^@\s]{6,}@/],
  ["Encryption key assignment", /CREDENTIALS_ENCRYPTION_KEYS=\w+:[A-Za-z0-9+/]{43}=/],
];

const all = process.argv.includes("--all");
const named = process.argv.slice(2).filter((a) => !a.startsWith("--"));
// Named files and --all read the working tree; the default reads the staged version (what would be committed).
const fromDisk = all || named.length > 0;
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).split("\n").filter(Boolean);
const files = named.length > 0
  ? named.map((f) => f.replaceAll("\\", "/"))
  : all ? git("ls-files") : git("diff", "--cached", "--name-only", "--diff-filter=ACM");

const findings: string[] = [];
for (const file of files) {
  if (/(^|\/)\.env(\.|$)/.test(file) && !file.endsWith(".example")) {
    findings.push(`${file}: .env files must never be committed`);
    continue;
  }
  if (/\.(png|jpg|jpeg|gif|ico|woff2?|lock)$/.test(file) || file === "package-lock.json") continue;
  let text: string;
  try {
    if (statSync(file).size > 2_000_000) continue;
    text = fromDisk ? readFileSync(file, "utf8") : execFileSync("git", ["show", `:${file}`], { encoding: "utf8" });
  } catch {
    continue;
  }
  text.split("\n").forEach((line, i) => {
    if (line.includes("secret-scan:allow")) return;
    for (const [name, re] of PATTERNS) if (re.test(line)) findings.push(`${file}:${i + 1}: possible ${name}`);
  });
}

if (findings.length > 0) {
  console.error("Secret scan failed:\n  " + findings.join("\n  "));
  console.error("\nIf this is a false positive, append the comment `secret-scan:allow` to the line.");
  process.exit(1);
}
console.log(`Secret scan passed (${files.length} file(s) checked).`);
