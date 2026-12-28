# Rollback quick reference

Use this to undo an **already successful** release. If deployment failed or
SSH dropped, inspect the live route first; the locked deployer may already
have restored the original service.

```bash
cd "$HOME/api"
head -n 5 .deploy_history
grep 'set \$api_backend' /opt/infra/nginx/live/api.conf
docker ps -a --filter name=api- --format '{{.Names}} {{.Image}} {{.Status}}'
bash scripts/deploy.sh --rollback
```

Compare the displayed **line 2** target to the intended previous release.
Enter `yes` only if it matches. `--rollback --auto` skips the prompt, not
the lock, pull, image checks, or health checks. Verify the new first line,
container image, routed `/health` and a real authenticated operation.

If the registry image is unavailable, history is incomplete, or nginx and
the running slots disagree, stop. Do not delete either slot, force the lock,
or run database rollback SQL. See [recovery procedure](ROLLBACK_SYSTEM.md).
