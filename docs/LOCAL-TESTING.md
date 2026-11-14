# Local live testing

How to run Readback against real, public APIs on your own machine, alongside the demo, with backups.

This is for **intermittent functional testing**. It runs while the computer is on and awake, so it is not an availability measurement (see [Reading the numbers](#reading-the-numbers)).

## Two separate environments

| | Demo and development | Live testing |
|---|---|---|
| Purpose | Reproduce failures on demand with the controllable demo API | Watch how real APIs actually behave |
| Start | `npm run dev` + `npm run demo-api` (+ `npm run demo`), or `docker compose up` | `npm run live:up` |
| Settings file | `.env` | `.env.live` |
| Database | `data/pglite` (or Docker volume `readback_pgdata`) | Docker volume `readback-live_pgdata` |
| Dashboard | http://localhost:5173 (Vite) or http://localhost:3000 | **http://localhost:3080** |
| Demo API | Yes, allow-listed past the SSRF protection | No. Only public addresses can be monitored |

The two never share containers, networks, databases, tokens or encryption keys, so both can run at the same time.

The live stack is defined in [`compose.live.yml`](../compose.live.yml). It refuses to start without `.env.live`, so it can never fall back to the development `.env`.

## First-time setup

Requires Docker Desktop.

```powershell
npm run live:init     # creates .env.live with fresh random secrets (git-ignored; never overwrites)
npm run live:up       # builds the image the first time (a few minutes), then starts
```

1. **Copy the contents of `.env.live` into a password manager** (Bitwarden, KeePassXC, …).
   - It holds `CREDENTIALS_ENCRYPTION_KEYS`. Without it, API credentials stored in the database, and in every backup, can't be decrypted.
   - Don't keep copies in cloud-synced folders (OneDrive, Google Drive, Dropbox) or anywhere in the repository.
2. **Open http://localhost:3080** and sign in with the `API_TOKEN` value from `.env.live`.

## Everyday commands

| Command | What it does |
|---|---|
| `npm run live:up` | Start (or resume) the stack. Takes a few seconds. |
| `npm run live:down` | Stop and remove the containers. **Data is kept.** |
| `npm run live:ps` | Show container status. |
| `npm run live:logs` | Follow the logs (Ctrl+C to stop following). |
| `npm run live:update` | Rebuild from the current working tree and restart, to pick up code changes. |
| `npm run live:backup` | Back up the database (see [Backups](#backups)). |

> **Never run `docker compose -f compose.live.yml down -v`.** The `-v` flag deletes the database volume.

## What happens when…

- **Docker Desktop is closed or `live:down` is run.**
  - Each container gets up to 95 seconds to stop: in-flight checks finish and their results are saved.
  - Nothing is lost.
- **Windows shuts down or restarts.**
  - Containers are stopped. PostgreSQL is crash-safe and recovers on the next start.
  - The containers use `restart: unless-stopped`, so they start again whenever Docker Desktop starts, unless you stopped them with `live:down`.
  - Whether Docker Desktop itself starts at login is a Docker Desktop setting.
- **The computer sleeps.**
  - Everything freezes and resumes on wake.
  - A check that was in progress at that moment may be recorded as a timeout or network error.
- **The stack starts again after any gap.**
  - Every monitor that is overdue runs **once**: there is no burst of catch-up checks.
  - Its next run is then scheduled a normal interval later.
  - Incidents that were open stay open until the API is seen healthy again, so their "resolved" time can be later than the real recovery.
- **The internet connection drops while running.**
  - Every monitor fails with network errors and may open incidents.
  - Alerts that can't be delivered are retried and may arrive after you reconnect.
  - Treat incidents that line up with your own outage as noise. Gap detection is a possible later feature.
- **A container crashes.** Docker restarts it automatically.

## Choosing monitors and intervals

Pick intervals from the API's rate limit and terms of use, not from a default. Keep total usage, including retries, well under 10% of any limit.

| Kind of API | Suggested interval |
|---|---|
| GitHub REST API without a token (60 requests/hour per IP, shared with other unauthenticated use) | 15 min, at most 2 monitors |
| GitHub REST API with a fine-grained read-only token (5,000/hour) | 5 min |
| Free public data APIs (weather, currency, countries): often daily caps or non-commercial terms | 10–15 min |
| Test services (httpbin-style) | 10 min |
| APIs you own | 1–5 min |

- Use **failure threshold 2** for third-party APIs, so a single blip doesn't open an incident.
- Don't add authentication headers in the "headers" box. Use the **Authentication** section, which is encrypted.
- If a monitor fails oddly, it may be a network-level block rather than the API. Check the API from a browser, and keep any VPN either always on or always off during testing, so results stay comparable.

The stack starts empty. Three starter monitors (GitHub REST API, Open-Meteo, httpbin) are reasonable examples to add or replace.

## Reading the numbers

**Uptime figures only cover the time the stack was running.**
- Periods when the computer was off or asleep are simply absent. They are *not* counted as downtime, and they are *not* counted as uptime.
- An "uptime 100%" figure here means "healthy whenever it was observed", not "available around the clock".
- Use this period to judge **usefulness**:
  - Did drift detection catch real changes?
  - Were alerts actionable?
  - What was missing?

## Backups

Backups are PostgreSQL's own custom-format dumps, made with `pg_dump` inside the database container, so nothing needs installing on Windows.

```powershell
npm run live:backup          # writes a dump, keeps the newest 14
npm run live:restore-test    # restores the newest dump into a scratch database, verifies it, deletes the scratch copy
```

**Where backups go:**
- The default is `%LOCALAPPDATA%\Readback\backups`: local only, outside the repository, and not synced by OneDrive.
- Override it with the `READBACK_BACKUP_DIR` environment variable. The script refuses folders inside the repository and folders that look cloud-synced.

**Backups are not encrypted.** They contain:
- monitor settings and URLs;
- **webhook URLs in plain text** (a Slack or Discord webhook URL works like a password);
- API credentials, encrypted with the key in `.env.live`.

So:
- Keep them in the local folder.
- To copy one off the machine, put it in an encrypted archive first (for example 7-Zip, AES-256, with a password from your password manager).
- Never store `.env.live` next to a backup.

| You have | You can recover |
|---|---|
| A backup and the `.env.live` secrets | Everything |
| A backup only | Everything except stored API credentials (re-enter them) |
| `.env.live` only | Nothing; the data is in the backup |

Back up before risky changes, such as `live:update` after large code changes. Run `live:restore-test` occasionally: a backup you've never restored is only a hope.

## Restoring

```powershell
npm run live:restore -- "C:\Users\<you>\AppData\Local\Readback\backups\readback-live-<timestamp>.dump"
```

You are asked to type `restore`. The script then:
1. backs up the current data;
2. restores the dump into a scratch database and verifies it;
3. stops the app and swaps the databases (the current one is kept as `readback_previous`);
4. starts the app again.

If anything fails before the swap, live data is untouched.

**To undo a restore,** go back to the database you had before:

```powershell
docker compose -f compose.live.yml --env-file .env.live stop api worker
docker compose -f compose.live.yml --env-file .env.live exec -T postgres psql -U readback -d postgres -c "ALTER DATABASE readback RENAME TO readback_discard" -c "ALTER DATABASE readback_previous RENAME TO readback" -c "DROP DATABASE readback_discard"
docker compose -f compose.live.yml --env-file .env.live start api worker
```

**Once you're happy with a restore,** delete the old copy to free space:

```powershell
docker compose -f compose.live.yml --env-file .env.live exec -T postgres psql -U readback -d postgres -c "DROP DATABASE readback_previous"
```

**On a new machine, or after a Docker Desktop reset:**
1. Recreate `.env.live` from your password manager. `CREDENTIALS_ENCRYPTION_KEYS` must match; the other values may be new.
2. Run `npm run live:up`, which creates an empty database.
3. Run `npm run live:restore -- <file>`.

## Removing the live environment completely

1. Back up first if you might want the data.
2. Run `docker compose -f compose.live.yml --env-file .env.live down -v`. This deletes the database.
3. Delete `.env.live` and, if you want, the backup folder.
