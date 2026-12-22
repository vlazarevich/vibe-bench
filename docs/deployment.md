# Deploy the dashboard

For Vercel with Neon or an existing PostgreSQL database, see the [Vercel guide](vercel.md).

The dashboard is one Node 24 process serving the web app, the dashboard API, and the worker API. It stores everything in PostgreSQL 18: its own embedded server by default, or an external one through `DATABASE_URL`. Runners connect outbound to it; see the [release guide](releases.md) to install them.

Choose one of these:

| Option | Database | Best for |
| --- | --- | --- |
| [Docker Compose](#docker-compose) | PostgreSQL 18 container | Any Linux host or VM with Docker |
| [Release archive](#release-archive) | Embedded or external | Hosts without Docker, with systemd |
| [Another container host](#other-container-hosts) | External | Cloud platforms that run an image or build a `Dockerfile` |
| [Source checkout](../README.md#run-a-production-build) | Embedded or external | Development and testing |

Every option needs `VIBE_APP_PASSWORD` once the dashboard listens beyond loopback; it refuses to start otherwise. For access from other machines, set `VIBE_PUBLIC_URL` to the HTTPS address users and runners open, and terminate HTTPS in a reverse proxy that preserves the `Host` header.

## Docker Compose

Each release attaches `compose.yml`, `Caddyfile`, and `compose.env.example`. The release's `compose.yml` runs PostgreSQL 18 and that release's dashboard image from `ghcr.io/vlazarevich/vibe-bench`, and adds Caddy for automatic HTTPS under the `https` profile.

```sh
mkdir vibe-bench && cd vibe-bench
base=https://github.com/vlazarevich/vibe-bench/releases/latest/download
curl -fsSLO "$base/compose.yml" && curl -fsSLO "$base/Caddyfile"
curl -fsSL -o .env "$base/compose.env.example"
# Edit .env: POSTGRES_PASSWORD from `openssl rand -hex 32`, and a long VIBE_APP_PASSWORD.
docker compose up -d
```

The database password goes into a connection URL, so avoid `/`, `#`, `?`, `%`, and `$`; a hex value is safe.

The dashboard listens on `http://127.0.0.1:8080`. Change `VIBE_BIND_ADDRESS` and `VIBE_HTTP_PORT` to expose it elsewhere.

For public HTTPS, point a DNS record at the host, open ports 80 and 443, set `VIBE_DOMAIN` in `.env`, then run `docker compose --profile https up -d`. `VIBE_PUBLIC_URL` defaults to `https://<VIBE_DOMAIN>`; Caddy refuses to start without a domain. Caddy obtains certificates and forwards to the dashboard. The dashboard trusts forwarding headers only from Caddy's fixed address (`VIBE_CADDY_ADDRESS`, default `172.31.250.10` in subnet `VIBE_DOCKER_SUBNET`).

A release's compose file names that release's image by digest, and PostgreSQL and Caddy too. `VIBE_VERSION` overrides it, so leave that unset in `.env` unless you need another version. The `latest` tag follows the repository's latest stable release. A fork publishes its own image: set `VIBE_IMAGE=ghcr.io/<owner>/<repo>`, or build locally with `docker compose up -d --build` from a checkout of `deploy/docker`.

Data lives in the `postgres` volume. See [upgrade](#upgrade) and [back up and restore](#back-up-and-restore).

The image also runs alone with its embedded database in the `/data` volume:

```sh
docker run -d --init --stop-timeout 60 -p 127.0.0.1:8080:8080 \
  -e VIBE_APP_PASSWORD=change-me -v vibe-bench:/data ghcr.io/vlazarevich/vibe-bench
```

`--init` reaps child processes, and the 60-second stop timeout lets embedded PostgreSQL shut down cleanly instead of recovering on the next start.

## Release archive

The archive `vibe-bench-dashboard-<version>-linux-x64.tar.gz` contains the built server and web app plus production dependencies, including embedded PostgreSQL for Linux x64. It needs Linux x64 with glibc and Node 24.

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/vlazarevich/vibe-bench/releases/latest/download/install-dashboard.sh | sh
```

The installer verifies the release checksum and installs to `~/.local/share/vibe-bench`, or `/opt/vibe-bench` as root. `VIBE_DASHBOARD_VERSION` pins a version, `VIBE_DASHBOARD_INSTALL_DIR` changes the location, and `VIBE_REPOSITORY=<owner>/<repo>` installs from a fork's releases.

A first install writes `.env` beside the program with port 8080 and `VIBE_LOCAL_ROOT` pointing outside the installation: `~/.local/state/vibe-bench`, or `/var/lib/vibe-bench` as root, or `VIBE_DASHBOARD_STATE_DIR`. Reinstalling replaces the program and keeps `.env`; `VIBE_DASHBOARD_STATE_DIR` then has no effect, because `VIBE_LOCAL_ROOT` in the kept `.env` decides. The installer refuses to proceed if any PostgreSQL data is found inside the installation, and replaces only a previous release installation, never a source checkout. An upgrade interrupted midway is completed or rolled back on the next run. Restart the dashboard after an [upgrade](#upgrade).

Run it directly:

```sh
cd ~/.local/share/vibe-bench
# Edit .env: set VIBE_APP_PASSWORD, and DATABASE_URL for an external database.
node --env-file-if-exists=.env dist/server/serve.mjs
```

Or, installed as root to `/opt/vibe-bench`, as a systemd service. Embedded PostgreSQL refuses to run as root, so a root install runs only this way:

```sh
sudo useradd --system --home /var/lib/vibe-bench --shell /usr/sbin/nologin vibe-bench
sudoedit /opt/vibe-bench/.env    # set VIBE_APP_PASSWORD, VIBE_PUBLIC_URL, and DATABASE_URL if external
sudo cp /opt/vibe-bench/deploy/systemd/vibe-bench.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now vibe-bench
```

The service reads `/opt/vibe-bench/.env`, the same file the installer created and keeps across upgrades, and then `/etc/vibe-bench/env` if that exists. It listens on `127.0.0.1:8080`, keeps embedded database state in `/var/lib/vibe-bench`, and expects `node` on the system `PATH`. Put a reverse proxy such as Caddy or nginx in front for HTTPS.

## Other container hosts

A cloud platform can run the published image, or build the `Dockerfile` from a fork. It needs:

- an external PostgreSQL 18 database in `DATABASE_URL`, unless the platform gives the container a persistent volume at `/data`;
- `VIBE_APP_PASSWORD`, and `VIBE_PUBLIC_URL` with the HTTPS address that the platform serves;
- traffic sent to port 8080, or the port set in `VIBE_PORT`, with the `Host` header kept;
- `/api/health` as the health check, and at least 60 seconds to stop;
- request bodies of at least 4.5 MB, for the runner's uploads.

Name the image by its version or digest, not `latest`, so that the platform upgrades only when you decide. The release notes list the digest. When the platform builds the image, pass the commit as the build argument `VIBE_COMMIT`; otherwise `/api/version` cannot report it.

## Check the running version

```sh
curl -fsS http://127.0.0.1:8080/api/version   # or your public address
```

This returns the version and the commit it was built from, without logging in. Compare them with the release: its notes name the commit. `vibe-runner --version` prints the runner's release.

## Upgrade

1. Read **Before you upgrade** in the notes of every release you skip.
2. Let runs finish, then stop the runners. A runner with unfinished work cannot deliver it after the worker protocol changes.
3. [Back up](#back-up-and-restore) the database. Migrations run when the new version starts and cannot be reversed.
4. Install the new version and start it:
   - **Compose**: download the new `compose.yml` over the old one, then run `docker compose pull && docker compose up -d --wait`.
   - **Release archive**: run the installer again, then restart the dashboard, for example with `sudo systemctl restart vibe-bench`.
   - **Another host**: change the image version.
5. Check `/api/health`, the [running version](#check-the-running-version), and that existing runs and results open.
6. Update every runner to the same release, then start it again. Its pairing is kept.

   ```sh
   curl --proto '=https' --tlsv1.2 -fsSL https://github.com/vlazarevich/vibe-bench/releases/latest/download/install-runtime.sh |
     VIBE_RUNTIME_VERSION=v0.1.0 sh
   ```

If the runner and dashboard use different worker protocols, the runner stops and says which of them to update. Releases with the same protocol work together, but use the same release for both.

## Back up and restore

Everything the dashboard stores is in its database, including result files. Also keep a copy of `.env`, which holds the passwords. Backups contain password hashes, prompts, and results, so store them privately. Runners keep their own pairing and unsent results in `~/.local/state/vibe-runner`.

**Compose.** Back up while everything runs:

```sh
docker compose exec -T postgres pg_dump -U vibe vibe > backup.sql
```

Restore into an empty database. This deletes what the database holds now, so back that up first if it matters:

```sh
docker compose stop dashboard
docker compose up -d --wait postgres
docker compose exec -T postgres dropdb -U vibe --force vibe
docker compose exec -T postgres createdb -U vibe vibe
docker compose exec -T postgres psql -U vibe -d vibe -q -v ON_ERROR_STOP=1 --single-transaction < backup.sql
docker compose up -d --wait
```

**Embedded database.** Stop the dashboard first, because a copy of a running database is not usable. Then copy the whole state directory, `VIBE_LOCAL_ROOT`:

```sh
sudo systemctl stop vibe-bench
sudo cp -a /var/lib/vibe-bench /var/lib/vibe-bench.backup
sudo systemctl start vibe-bench
```

To restore, stop the dashboard, move the current directory aside, copy the backup to its place with `cp -a`, and start the dashboard.

**External database.** Use your provider's snapshots, or `pg_dump` and `psql` version 18 with the same options as above.

Try a restore on a separate installation before you need one. Restoring returns to the time of the backup. A runner that delivered results after it, or was paired after it, no longer matches the database: cancel its unfinished run and pair it again.

## Recover from a failed upgrade

Nothing is rolled back automatically. Find out which step failed before changing anything: run `docker compose ps` and `docker compose logs dashboard`, or `journalctl -u vibe-bench`, and note what `/api/version` returns.

| What happened | State | What to do |
| --- | --- | --- |
| The download or installer failed | The old version is installed and the data is unchanged | Run it again. An interrupted installation is completed or restored by the next run. |
| The new version does not start, and the log shows a database error | All migrations are applied together or not at all, so the data is as the old version left it | Correct the cause, such as disk space or permissions, and start it again. If only the migration failed, you can also start the old version again. |
| The new version started, but does not work correctly | The database is migrated | Prefer a corrected release. To return to the old version, stop the dashboard, restore the backup made before the upgrade, and install the old version. Work done since the backup is lost, so keep a backup of the current state too. |
| Runners stop with an upgrade message | Their pairing and unsent results are kept | Update the side that the message names. |

Do not start an older version on a migrated database. To install a specific version, set `VIBE_DASHBOARD_VERSION` or `VIBE_RUNTIME_VERSION`, or use that release's `compose.yml`.

## Settings

| Variable | Meaning |
| --- | --- |
| `VIBE_APP_PASSWORD` | Shared dashboard password. Required for a non-loopback `VIBE_HOST`. |
| `VIBE_PUBLIC_URL` | Public origin, such as `https://bench.example.com`. Required for remote browsers. |
| `VIBE_TRUSTED_PROXY` | Comma-separated proxy addresses or CIDRs trusted for client IPs. |
| `DATABASE_URL` | External PostgreSQL 18. `POSTGRES_URL` is accepted too. Unset means embedded. |
| `VIBE_LOCAL_ROOT` | Embedded database state directory. |
| `VIBE_HOST`, `VIBE_PORT` | Listener address and port. `::1` binds IPv6 loopback, but browsers then need `VIBE_PUBLIC_URL`. |
| `VIBE_WORKER_HOST`, `VIBE_WORKER_PORT` | Optional worker-only listener. |
| `ARTIFICIAL_ANALYSIS_API_KEY` | Optional model catalog enrichment. |
| `VIBE_MODEL_CATALOG_URL` | Optional catalog endpoint replacing Artificial Analysis. It receives the API key. See the [catalog contract](contracts/results.md#model-catalog). |

`GET /api/version` reports the [running version](#check-the-running-version). `GET /api/health` returns 200 once the database and listener are ready, under any `Host`, for container and load-balancer probes.
