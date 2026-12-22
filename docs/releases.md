# Release

A release publishes one version of the whole project from one commit. Every release has the same files, even when only the dashboard changed:

| File | Contents |
| --- | --- |
| `vibe-runner-v<version>-linux-x64.tar.gz`, `install-runtime.sh` | The runner for Linux x64 with glibc. It includes Node and its dependencies. |
| `vibe-bench-dashboard-v<version>-linux-x64.tar.gz`, `install-dashboard.sh` | The self-hosted dashboard |
| `compose.yml`, `Caddyfile`, `compose.env.example` | The container deployment. `compose.yml` names that release's image, PostgreSQL, and Caddy by digest. |
| `SHA256SUMS` | Checksums of the other seven files |

The container image is `ghcr.io/<owner>/<repo>:v<version>`. Releasing deploys nothing; operators [upgrade](deployment.md#upgrade) their own installations.

## Version

`version` in `package.json` is the only place the version is set: `MAJOR.MINOR.PATCH`, with a suffix such as `-rc.1` for a prerelease. The runner, dashboard, and image are all built from it, and the tag must be the same version with a `v` in front.

- **MAJOR**: an operator must change something beyond the normal upgrade.
- **MINOR**: new behavior, including a new [worker protocol](contracts/runner-protocol.md#connection).
- **PATCH**: fixes only.

A build from `main` reports the version in `package.json` too. The commit in [`/api/version`](contracts/server-errors.md#version) tells such builds apart. Never reuse a published version for other code or files.

Releases are built only from commits on `main`. There are no maintenance branches: a fix for an older version is part of the next release.

## Prepare

1. Assign the release milestone to every included issue.
2. In a pull request, set the version in `package.json` and write `docs/release-notes/<version>.md`:

   ```markdown
   ## Changes

   - Results can be filtered by license. (#123)

   ## Before you upgrade

   Update runners together with the dashboard, because the worker protocol changed. (#124)
   ```

   Write from the included issues, for people who use or operate Vibe bench. Describe only what they can observe, and link each issue. Leave out refactoring, tests, and tooling. Under **Before you upgrade**, say what to do about protocol changes, settings, long migrations, and anything that cannot be undone, or say that no action is needed.
3. If the release changes the database schema, make sure `tests/fixtures/databases/` holds data written by the previous release. [Verification](verification.md#what-the-tests-cover) explains how it is used.
4. Merge the pull request after the usual review, acceptance, and required checks.

## Publish

Tagging and publishing each need their own authorization.

1. Tag the merged commit:

   ```sh
   git switch main && git pull --ff-only
   git tag -a v0.1.0 -m 'v0.1.0'
   git push origin v0.1.0
   ```

2. Wait for the **release** workflow. It refuses a tag that is not on `main`, differs from `package.json`, has no finished notes, or is already published. Then it
   - runs `pnpm check`, builds the runner and the dashboard archive, and tests the compiled runner;
   - builds the image, tests it with compose, and pushes it under the version tag;
   - assembles the files, starts the packaged dashboard, checks its version and commit, pairs the packaged runner with it, and runs the release's own `compose.yml` with the pushed image;
   - checks that the image can be pulled without logging in, and prepares a draft release.
3. For the first image only, the last check fails, because GitHub creates packages as private. Make the package public in its settings, then rerun the failed job.
4. Read the draft. Its notes end with the source commit and the image digest.
5. Publish it. The files and the image are already available, so the version can be installed at once. The installers and the image's `latest` tag follow GitHub's latest release, so untick **Set as the latest release** if a newer version is already published.
6. The **container image** workflow then moves `latest` to the same image, unless the release is a prerelease or not the latest one.

Forks publish to their own release page and `ghcr.io/<owner>/<repo>`.

## If a release fails

Nothing is undone automatically. The workflow names the failed step, and nothing is public until you publish the draft, except an image under its version tag.

| State | What to do |
| --- | --- |
| A check, build, or test failed because of the code | Fix it through a pull request with a new version. Do not move the tag. |
| A step failed because of the network or GitHub | Rerun the failed jobs. An unpublished draft and its image are replaced. |
| The draft has a mistake in its notes | Edit the draft. Rerunning the last job replaces your edit with the file from the tag. |
| Moving `latest` failed after publishing | Rerun that job. The release itself is complete, and its files do not use `latest`. |
| A published version is bad | Untick its latest designation or mark it as a prerelease, say so in its notes, and publish a corrected version. Do not replace its files. The image's `latest` tag stays until the corrected release is published. |

An installed version keeps running until its operator changes it. [Recovery](deployment.md#recover-from-a-failed-upgrade) describes what they can do.

## Update pinned images

`Dockerfile` and `deploy/docker/compose.yml` name each image by version and digest, so that a build or deployment never changes by itself. To update one, change both parts together:

```sh
docker buildx imagetools inspect postgres:18.7 --format '{{json .Manifest}}' | jq -r .digest
```

Use the digest of the image index, which covers every platform. The Node version must equal `.node-version`. Check for security updates before each release.

## Build and check locally

Use Linux x64 glibc, the Node version in `.node-version`, pnpm 11.22.0, and the prerequisites in [verification](verification.md).

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm check
pnpm build:runtime
pnpm test:binary
pnpm build:dashboard          # after pnpm build, which pnpm check includes
pnpm release assemble --image "ghcr.io/example/vibe-bench@sha256:$(printf '0%.0s' {1..64})"
pnpm release verify           # everything in dist/release except the image, whose digest is a placeholder here
sh scripts/smoke-compose.sh   # needs access to a Docker daemon
```

The files are under `dist/runtime/`, `dist/dashboard/`, and `dist/release/`. CI runs the same commands on every pull request.

The build uses Node's single-executable application support. It embeds a compressed bundle and the pinned Playwright library. Each invocation extracts those files into a fresh private temporary directory and removes them on normal exit. A killed process can leave its temporary directory behind. Runtime credentials and saved results use the configured state directory, independently of these temporary dependency files.

## Install the runner

Install the runner from the same release as the dashboard. The default installer downloads the latest published stable release. Draft releases are unavailable to the installer.

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/vlazarevich/vibe-bench/releases/latest/download/install-runtime.sh | sh
```

To pin a version and installation directory, put the environment variables on the shell side of the pipe.

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/vlazarevich/vibe-bench/releases/download/v0.1.0/install-runtime.sh |
  VIBE_RUNTIME_VERSION=v0.1.0 VIBE_RUNTIME_INSTALL_DIR="$HOME/.local/bin" sh
```

The installer verifies the archive against that release's SHA-256 checksum, runs the executable's version command, then replaces the installed executable. A failed download, checksum mismatch, or invalid archive leaves the previous executable intact. The default destination is `~/.local/bin/vibe-runner`. Add `~/.local/bin` to `PATH` if necessary.

Pair after installation. Copy the command from **Runtimes → Add new**, then run `vibe-runner run` or `vibe-runner run-once`. The installer does not enroll the runtime, install Codex, Claude Code, or OpenCode, or perform their login flows. Install and authenticate those tools separately before pairing or probing readiness.

Linux x64 with glibc 2.28 or newer is the only published target. Git is needed for repository tasks. Browser and image tasks require the Chromium and FFmpeg revisions used by Playwright 1.56.1, plus their system libraries. On a machine with Node available for provisioning, `npx playwright@1.56.1 install --with-deps chromium` installs those prerequisites. Provisioning browsers is separate from runtime installation. A provisioned machine does not need Node afterward. Preserve the Playwright browser cache, or set `PLAYWRIGHT_BROWSERS_PATH` to its provisioned location.
