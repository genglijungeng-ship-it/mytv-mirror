# altare-verifier

24h live-source probe running on the Altare free app (backup / second pair of eyes).
Pulls the playlist, probes entries in rotating batches (small Range GET, short timeout,
modest concurrency), and reports aggregates.

- Overseas failures are **suspect only** — never judged dead, never deletes/replaces sources.
- `/health`, `/status`: totals / probed / ok / suspect / unjudgeable.
- `/suspects`: channel name + group + host + code only (no full URLs, token safety).
- Env: `PLAYLIST_URL` (secret-ish, set in console only), `BATCH`, `INTERVAL_MS`,
  `CONCURRENCY`, `TIMEOUT_MS`, `SKIP_HOST_PATTERNS` (comma list, e.g. geo-blocked hosts
  that must not be judged from overseas).
- No proxying or traffic forwarding of any kind.
