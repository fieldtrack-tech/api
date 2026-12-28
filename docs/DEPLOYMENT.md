# API Deployment Guide

This describes the checked-in workflow. Local tests do not validate the live
VPS or database.

## CI/CD Flow (GitHub Actions)

Primary workflow: `.github/workflows/deploy.yml`

Pipeline behavior:

1. `validate`: resolve the SHA, verify the deep scan, typecheck, audit runtime
   dependencies, replay migrations, check field SQL, bootstrap and run tests.
2. `build-push`: build and scan the production image, check Node/TLS, record digest/provenance
   and push full/short SHA tags to GHCR. PR digest comparison is advisory.
3. `deploy`: use one SSH session to sync the exact commit, run VPS preflight,
   deploy and verify the active container and routed health.
4. `sync-beta`: fast-forward an existing `beta` to the exact deployed SHA.
   Missing or divergent branches are left alone. A sync failure does not undo
   an already successful deployment.

Only a successful deep scan triggered by a push to `master` starts an automatic
release. The weekly scan does not deploy. Manual dispatch must use the `master`
branch and requires a successful deep scan of the exact commit. A successful
CodeQL run means the analysis completed, not that every finding was resolved.

PR validation and production deployment block on `npm audit --omit=dev
--audit-level=high` and a Trivy HIGH/CRITICAL scan of the production image.
The PR CodeQL scan runs separately in `.github/workflows/codeql.yml`.

Pushes to `beta` use `FIELDTRACK_PAT` to maintain a release PR into `master`.
The workflow requests squash auto-merge only if GitHub reports required status
checks; enable auto-merge and configure all release checks before relying on it.
Squash merges can leave the branches divergent. Reconcile them by review.

`update-base-images.yml` runs Mondays at 03:00 UTC on the default branch or
manually on a selected branch. It only builds when pinned digests change,
checks TLS and pushes the tested Dockerfile directly with `[skip ci]`. Branch
rules can reject that push. Removing the libssl overlay requires a separate
review of the unmodified distroless image.

## Docker Build and Runtime

Image is built in CI and tagged by commit SHA.

The Dockerfile builds with pinned Node 24.2.0 Debian-slim stages and ships a
pinned distroless Node 24 nonroot runtime. It includes an explicit libssl overlay
stage. There is no shell/curl in the final runtime; health uses `healthcheck.js`.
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
a normal deploy can reinstall the newest successful SHA (history line 1)
once. A recovered release still exits nonzero. Explicit `--rollback` selects
line 2, the prior successful release, and `--auto` only skips confirmation.

## Manual Deploy Commands

```bash
./scripts/deploy.sh <sha>
./scripts/deploy.sh --rollback
./scripts/deploy.sh --rollback --auto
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
