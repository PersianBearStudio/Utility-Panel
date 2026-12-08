#!/usr/bin/env python3
"""Release security scan: secrets, credentials, private data, dev artifacts.

Exit code 1 if anything suspicious is found (after allowlisting documented
placeholders like example values in .env.example / tests).
"""
import os, re, sys, hashlib

REL = sys.argv[1] if len(sys.argv) > 1 else "release/github-release"
issues, warnings = [], []

# --- 1. forbidden files ---------------------------------------------------------
FORBIDDEN_NAMES = {
    ".env", ".env.local", ".env.production", "dev.log", "server.log",
    "tsconfig.tsbuildinfo", "package-lock.json",
}
FORBIDDEN_DIRS = {"node_modules", ".next", ".git", "db", "data", "tmp", "dist", "build", ".claude", ".z-ai-config", "tool-results", "upload", "download", "skills", "release"}
FORBIDDEN_SUFFIX = (".db", ".sqlite", ".sqlite3", ".log", ".pem", ".key", ".p12", ".tsbuildinfo")

# --- 2. secret patterns ---------------------------------------------------------
SECRET_PATTERNS = [
    (r"gh[pousr]_[A-Za-z0-9]{20,}", "GitHub token"),
    (r"AKIA[0-9A-Z]{16}", "AWS access key"),
    (r"aws_secret_access_key\s*=\s*['\"][^'\"]+['\"]", "AWS secret key"),
    (r"-----BEGIN (RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----", "private key"),
    (r"eyJhbGciOi[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.", "JWT"),
    (r"xox[bpars]-[A-Za-z0-9-]{10,}", "Slack token"),
    (r"sk-[A-Za-z0-9]{20,}", "OpenAI-style API key"),
    (r"AIza[0-9A-Za-z_-]{30,}", "Google API key"),
    (r"postgres(ql)?://[^\s\"']*:[^\s\"']*@", "credential-bearing postgres URL"),
    (r"mysql://[^\s\"']*:[^\s\"']@", "credential-bearing mysql URL"),
    (r"(?i)(api[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token)\s*[:=]\s*['\"][A-Za-z0-9+/_-]{16,}['\"]", "assigned credential-looking value"),
]
# allowlisted content: example/placeholder values and test fixtures
ALLOW_SNIPPETS = (
    "REPLACE_WITH", "your-", "xxxxxx", "example", "changeme", "test", "dummy",
    "placeholder", "SPOTIFY_CLIENT_SECRET=", "CLIENT_SECRET env", "mock",
    "fake", "sample", "12345678", "<", "${", "base64", "b64urlEncode",
    "user:pass", "postgres://user:pass@",
)
SKIP_FILES = {"bun.lock", "package-lock.json"}  # lockfiles: hashes look like secrets

for root, dirs, files in os.walk(REL):
    rel_dir = os.path.relpath(root, REL)
    # forbidden directories
    for d in list(dirs):
        if d in FORBIDDEN_DIRS or (d.startswith(".") and d not in {".github"}):
            issues.append(f"forbidden directory: {os.path.join(rel_dir, d)}")
    for f in files:
        p = os.path.join(root, f)
        rel = os.path.join(rel_dir, f)
        if f in FORBIDDEN_NAMES or f.endswith(FORBIDDEN_SUFFIX):
            issues.append(f"forbidden file: {rel}")
            continue
        if f in SKIP_FILES or not os.path.isfile(p):
            continue
        try:
            with open(p, "rb") as fh:
                raw = fh.read()
        except OSError:
            continue
        # SQLite database magic
        if raw[:16] == b"SQLite format 3\x00":
            issues.append(f"SQLite database in release: {rel}")
            continue
        try:
            text = raw.decode("utf-8", errors="ignore")
        except Exception:
            continue
        for pat, what in SECRET_PATTERNS:
            for m in re.finditer(pat, text):
                snippet = m.group(0)
                if any(a.lower() in snippet.lower() for a in ALLOW_SNIPPETS):
                    continue
                issues.append(f"possible {what} in {rel}: ...{snippet[:40]}...")
                break
        # personal machine paths
        for m in re.finditer(r"/home/(?!z\b)[A-Za-z0-9_.-]+|/Users/[A-Za-z0-9_.-]+|C:\\Users\\[A-Za-z0-9_.-]+", text):
            warnings.append(f"machine path in {rel}: {m.group(0)}")
        # real IP-looking private hosts in non-doc files (allowlist tests/docs)
        if not re.search(r"\.(test|md)$|test/|docs/", rel):
            for m in re.finditer(r"\bpassword\s*[:=]\s*['\"][^'\"{}$]{6,}['\"]", text, re.I):
                snippet = m.group(0)
                if any(a.lower() in snippet.lower() for a in ALLOW_SNIPPETS + ("weak", "short", "boss-password", "admin-password-123", "root-password-1")):
                    continue
                warnings.append(f"assigned password in {rel}: {snippet[:60]}")

print(f"scanned: {sum(len(f) for _, _, f in os.walk(REL))} files under {REL}")
print(f"\n== BLOCKING ISSUES: {len(issues)}")
for i in issues:
    print("  !!", i)
print(f"\n== WARNINGS (manual review): {len(warnings)}")
for w in warnings[:40]:
    print("  ?", w)
sys.exit(1 if issues else 0)
