# API Deployment Guide

This describes the checked-in workflow. Local tests do not validate the live
VPS or database.

## CI/CD Flow (GitHub Actions)

`.github/workflows/pr.yml` is the only release entry point. PRs to `master`,
pushes to `master` and `fieldtrack-workflows`, and manual runs have the same
required **API CI** check: application validation, CodeQL and image validation.
Weekly CodeQL is analysis only. There is no automatic branch sync or PAT.

PRs and validation-branch pushes compare forward migrations to the merge base
with `master`. Run `bash scripts/check-migration-history.sh origin/master HEAD`
before review. Only the original migration tree may transition through
`e67971b` (enum syntax, absent CI tenant, two manual SQL files). The guard
checks those files against that exact commit and rejects further edits or
deletions. After integration, the new base is append-only. This does not
repair or authorize rewriting a hosted project's migration history.

**Existing Redis deployments:** the API uses BullMQ 6 with ioredis. FieldTrack
does not schedule legacy repeatable jobs. Before upgrading a shared or older
installation, check for v5 repeatable jobs on `distance-engine`, `analytics`,
`webhook-delivery` and `snapshot-engine` with the v5 `getRepeatableJobs()` API.
If present, stop the rollout and [migrate them to Job Schedulers on v5](https://docs.bullmq.io/guide/migrations/migrate-from-v5-to-v6)
before switching workers. Do not flush Redis. New empty instances need no conversion.

1. **Prepare GitHub.** Use read-only default workflow permissions. Require
   `API CI` on `master`. Restrict the `Production` environment to `master` and
   configure a reviewer. Set its `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`,
   `VPS_KNOWN_HOSTS` and optional `VPS_SSH_PORT` (default 22). Obtain the host
   public key through the console, not a scan on the deployment connection.
   Use `[host]:port` in the known-hosts line for a nonstandard port. Allow the
   repository's release job to write its GHCR package and attestations.
2. **Prepare the host.** Bootstrap infra first. As the deploy user, clone the
   API on clean `master` in `$HOME/api`, provision an untracked mode-600 `.env`
   from `.env.example`, and grant Docker and GHCR pull access. Confirm the
   runner can reach SSH; do not enable releases while connections time out.
3. **Validate without deployment.** Run **API validation and release** on
   `master` without checking `deploy`. CI uses synthetic configuration for
   unit tests and bootstrap. A separate ephemeral runner starts only the local
   API migration tree, Supabase Auth and Storage, and Redis. It exercises the
   built container, a completed snapshot job and reconciliation metrics.
   npm audit and Trivy block high/critical runtime and image findings. Review
   CodeQL findings separately: a successful run confirms analysis completed.
4. **Enable releases.** Set repository Actions variable
   `PRODUCTION_DEPLOY_ENABLED=true`. Pushes to `master` now release after
   validation. For a manual release, select `master` and check `deploy`; this
   repeats all checks including CodeQL at that revision. Approve the protected
   job. Approval delays beyond artifact retention (two days) require a new run.
5. **Verify.** The called `deploy.yml` checks current `master`, loads the
   tested image, preflights SSH, publishes the full SHA tag, pulls the returned
   GHCR manifest digest and compares the local image identities. It attests
   the manifest and sends `commit@sha256:digest` over pinned SSH. The VPS
   locks the checkout, checks the fetched tip again, fast-forwards without
   overwriting local state, runs readiness and deploys by digest. Verify routed
   `/health`, metrics, worker processing and login. On disconnect, inspect both
   slots and history before retrying. Disable the variable to pause new releases.

`update-base-images.yml` runs Mondays at 03:00 UTC or manually on `master`.
When amd64 digests change it builds and runs the runtime smoke test, then uploads a review
patch. Download and extract `base-images-<commit>`, inspect `base-images.patch`,
run `git apply --check base-images.patch` then `git apply base-images.patch`
on a review branch from that revision. Submit the Dockerfile through normal CI.

## Docker Build and Runtime

Image is built in CI and tagged by commit SHA.

The builder, production dependencies and Node binary share a pinned Node 24
Alpine linux/amd64 image. The shell-less final stage runs as UID/GID 65532
and contains a minimal signed Alpine package set (musl, C++ runtime, system
CAs, time zones and release metadata). APK's installed database is retained
for Trivy. Rebuilding can pick up Alpine security updates, so promote the
tested image by digest, never a rebuild. CI checks native Sharp JPEG decoding,
system trust and the direct Node entrypoint. Health uses `healthcheck.js`.
Docker health: 10 s interval, 5 s timeout, 30 s start period, five retries.
The runtime/deploy probes assume internal API port 3000.

Deployment script pulls the target image and starts it in inactive blue/green slot.

Important deploy invariant from `scripts/deploy.sh`:

- deployment success is based on container startup and `/health` routing checks
- script intentionally does not gate success on `/ready`

## Blue-Green Deploy Model

Slots:

- `api-blue`
- `api-green`

Flow:

1. resolve currently active slot
2. start/update inactive slot with new image
3. validate container health
4. switch nginx routing to new slot
5. validate routed `/health`
6. remove old slot after success

State files and lock handling are maintained by deploy script for deterministic slot switching and recovery behavior.

## Health Checks

API endpoints:

- `GET /health`: liveness/deploy gate
- `GET /ready`: deep dependency check (informational for ops, not deploy gate)

`/health` becomes healthy after listen, before worker startup. `/ready` currently
does not include its reported worker status in the overall ready decision and
has no explicit dependency-probe deadline. Neither checks migration parity.

Nginx and infra health are managed by infra repo and include `/infra/health` for proxy liveness.

## Rollback Logic

`scripts/deploy.sh` supports:

- interactive rollback: `--rollback`
- non-interactive rollback: `--rollback --auto`

CI never starts a second rollback session. Before reload, a failure leaves
existing traffic alone. After a reload attempt, the locked script restores
the saved nginx configuration on failed validation and verifies the old
route (or maintenance HTTP 503 on first deployment). A failed restore is
fatal: inspect nginx and both slots before removing a container or retrying.

The old container stays available until the replacement passes direct and
routed `/health` and stability checks. If the old container itself is down,
a normal deploy can reinstall the newest successful release (history line 1)
once. A recovered release still exits nonzero. Explicit `--rollback` selects
line 2, the prior successful release, and `--auto` only skips confirmation.

## Manual Deploy Commands

```bash
# Use the full commit and registry manifest digest from the release summary.
bash scripts/deploy.sh "$COMMIT_SHA@$MANIFEST_DIGEST"
bash scripts/deploy.sh --rollback
bash scripts/deploy.sh --rollback --auto
```

## Prerequisites on VPS

Managed primarily by infra repository:

- nginx deployed and healthy
- redis deployed and reachable
- `api_network` Docker network present
- infra path contracts available under configured infra root

Without these, API deployment will fail preflight validation.

## Database and client release checklist

- Back up and test migrations in a disposable/staging Supabase environment.
  Do not run `supabase db reset --linked --yes` on a company database.
- Never merge the standalone Android and API migration directories. Version
  numbers overlap with different SQL. Identify the owning project and compare
  installed migration history before applying any changes. The API hook issues
  application roles (`EMPLOYEE`/`ADMIN`), not the PostgREST `authenticated`
  role. The API uses privileged, tenant-scoped repositories. CI checks access
  for anonymous and unprovisioned authenticated users, not general direct
  table access with those application roles. Validate any direct clients
  separately; do not grant extra roles or disable RLS to make a check pass.
- The local forward migration chain now replays all 35 versions in isolated
  PGlite after correcting baseline/version history and keeping rollback SQL out
  of the forward sequence. This does not establish parity with an existing
  hosted schema; compare installed versions, private changes, grants and data
  before applying forward migrations to staging/production.
- FT-001 has a separate forward permission-only repair:
  `supabase/migrations/20261124000200_rpc_permissions_hardening.sql`. It revokes
  direct client execution of known backend RPCs and preserves backend/Auth roles.
  This repair does not require dropping tables or rewriting old migrations,
  but has **not** been applied by the agent. Review installed routines/grants,
  migration ownership and any additional DDL-owner defaults before an authorized
  staging/production application. Do not blindly replay the broken full chain.
- Apply field operations and deploy updated camera clients together. The API
  rejects old check-in bodies and selfies without matching GPS EXIF.
- An API image rollback does not undo SQL migrations. Plan compatibility and
  database recovery separately; do not automatically run the rollback SQL file.
- API deploy and infra nginx sync/watchdog now use the same
  `$INFRA_ROOT/nginx/live/.fieldtrack-routing.lock` (override both with the same
  `FIELDTRACK_ROUTING_LOCK_FILE` value). This is source-verified but has not been
  exercised during a live deploy/rollback overlap. The watchdog skips unchanged
  healthy routing; real infra applies may still recreate nginx.
- Physical-device camera/background tracking and live authenticated UI tests
  remain release checks; the audit did not deploy or perform them.

FT-001 verification before/after application: anonymous/authenticated/inherited
client roles must fail direct protected RPC calls, service-role API reads/workers
must retain execution, and the Supabase Auth hook must still issue expected
claims through its dedicated Auth admin role. The local 10-test PGlite suite
checks these permission behaviors, not production PostgREST configuration.
An API image rollback does not restore old client grants; do not reopen the
legacy exposure as part of rollback.
