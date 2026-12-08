# Security policy

Utility Panel is a self-hosted tool that fetches user-supplied URLs, so its
security posture matters. The full technical write-up (SSRF guard, session
design, token handling, threat model) lives in
[docs/SECURITY.md](docs/SECURITY.md).

## Supported versions

| Version | Supported |
| --- | --- |
| 1.2.x (main) | ✅ |
| < 1.2 | ❌ — upgrade |

## Reporting a vulnerability

Please report vulnerabilities privately:

1. open a **private security advisory** on the repository
   (GitHub → Security → Advisories), or
2. if that is not possible, contact the repository owner through the contact
   listed on their GitHub profile with the subject `security: utility-panel`.

Please include reproduction steps, affected edition (Full/Workers) and, if
you can, a suggested fix. You will receive an acknowledgement within 72
hours. Please avoid public disclosure until a fix is released.

## What counts as a security issue here

- SSRF bypasses (the guard in `src/lib/ssrf.ts` / the worker's inline guard)
- Authentication/session flaws (both editions share the same algorithm)
- Path traversal in artifact storage or the archiver
- Credential or token leakage in logs, responses or the deployment wizard
- XSS via the proxied content rewriting or the music metadata rendering

## Not security issues (please use normal issues)

- Rate limits on brute-force login (already implemented)
- Datacenter-IP blocking by third-party platforms
- The panel being reachable without auth in **open mode** — that is the
  documented first-run behavior and ends the moment the first account is
  created
