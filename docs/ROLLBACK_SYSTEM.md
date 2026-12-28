# Deployment history and recovery

`bash scripts/deploy.sh` owns the active slot and the five most recent
successful release entries in `$DEPLOY_ROOT/.deploy_history` (newest first).
Each new workflow release records `<40-character commit>@sha256:<64 hex>`.
The commit identifies source; the registry manifest digest selects the image.
The local Docker image ID is not the manifest digest. The deployer checks
the pulled image's OCI revision label before switching. Preserve GHCR
manifests for every retained history entry and keep the deploy user's pull
credentials current. Older plain SHA entries still resolve as tags and do
not have the immutability guarantee of a digest.

## Failure during deployment

1. Before switching, the candidate must start, pass Docker health and
   respond directly on `api_network`. A failed candidate never enters history.
2. After attempting a switch, the deployer restores the saved nginx config,
   validates and reloads nginx, then verifies routed `/health`. A first
   deployment restores explicit HTTP 503 maintenance instead. The candidate
   is not discarded if nginx restoration is uncertain.
3. If the old container is unhealthy during a normal release, the deployer
   may reinstall history **line 1** once under the same routing lock. Even
   successful recovery returns a failure for the requested release. A
   rollback or recovery cannot recursively start another recovery.
4. On `DEPLOY_FAILED_FATAL` or interrupted SSH, inspect the deployment log
   (`DEPLOY_LOG_FILE`, normally `/var/log/api/deploy.log`), both slots,
   `/opt/infra/nginx/live/api.conf`, and `active-slot` in `FIELDTRACK_STATE_DIR`
   (normally `/var/lib/fieldtrack`, fallback `$DEPLOY_ROOT/.fieldtrack`).
   Do not assume slot metadata alone identifies live traffic. Confirm nginx
   syntax with `docker exec nginx nginx -t`. Preserve logs and both images.

## Undo a successful release

Use the [quick reference](ROLLBACK_QUICKREF.md) to select **line 2**.
Fewer than two entries, a malformed target or an unavailable manifest
prevent rollback. For an explicitly reviewed older release, use
`bash scripts/deploy.sh "$COMMIT_SHA@$MANIFEST_DIGEST"` from the provisioned
checkout. Use the full `sha256:` digest in the Actions release summary.
Do not substitute a branch name or guess a short digest.

Successful rollback goes through the same health, nginx, stability and
history path as deployment. Repeating a matching healthy release on the
correct route is a no-op, except for repairing interrupted state writes.
The API deployer and infra nginx sync must use the same
`/opt/infra/nginx/live/.fieldtrack-routing.lock` or identical
`FIELDTRACK_ROUTING_LOCK_FILE` override. Never remove a held lock.

Image rollback does not reverse schema, RLS, credentials or data. Check
backward compatibility before rolling back and verify `/ready`, workers,
login, and a scoped request separately; only `/health` gates routing.
See [deployment prerequisites](DEPLOYMENT.md).
