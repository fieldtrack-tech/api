# FieldTrack — Observability Architecture

Updated: 2026-12-22. The API owns instrumentation; the separate infra repository
owns monitoring services. Configuration files are not evidence that the stack
is running or that every alert has a valid input series.

## API surfaces

| Surface | Implementation |
|---|---|
| `GET /metrics` | OpenMetrics via `prom-client`; production requires the scrape bearer token |
| `GET /health` | Bootstrap/process liveness with config hash; deploy gate |
| `GET /ready` | JSON Redis/Supabase/queue checks with a 3-second response cache |
| `/internal/*`, `/admin/system-health` | Authenticated operational JSON, not metrics exposition |
| OTLP traces | Export to `TEMPO_ENDPOINT` + `/v1/traces`, default `http://tempo:4318` |
| Structured logs | Pino stdout with request/trace context when available |

HTTP metrics use method, route-pattern and status labels. The infra scrape
configuration adds `service=fieldtrack-api` and slot labels. Worker/queue,
API-key, retry-intent, DLQ and rate-limit metrics are defined in
`src/plugins/prometheus.ts`. Log correlation is available only when there is
an active recorded span; telemetry initialization is not proof of full coverage.

## Current infra wiring

- Compose declares Prometheus, Grafana, Loki, Tempo, Promtail, Alertmanager,
  blackbox, node-exporter and redis-exporter on the private `api_network`.
  Tempo accepts OTLP/gRPC and OTLP/HTTP and persists to a local Docker volume;
  this is a single-host configuration, not a horizontally scalable trace store.
- Grafana is routed under `/monitor/` in both active and maintenance nginx
  templates. Login is required; anonymous access and self-registration are
  disabled. Prometheus, Loki and Tempo are provisioned as datasources.
- Prometheus scrapes both API slots' `/metrics`; the inactive slot being down is
  expected. Routed `/health` is a blackbox HTTP probe, not direct metric scraping.
- The `api-ready` job uses blackbox `probe_success` against the API's JSON
  `/ready` endpoint; it does not scrape JSON as Prometheus exposition.
- The global snapshot alert reads the last-success timestamp exported by the
  reconciliation worker. It fires when the metric is absent or older than ten
  minutes. Tenant-specific freshness remains available from the authenticated
  admin endpoint.
- Availability and snapshot alert fixtures are checked in. Prometheus 2.52.0
  `promtool check rules` and `promtool test rules` pass locally. Docker-backed
  scrape, notification and service startup behavior still requires CI/staging.

## Operations

Inspect API logs, `/admin/system-health` and queue state before interpreting
scrape health as business readiness. `/ready` currently omits worker status from
its overall ready decision and its dependency probes have no explicit deadline.
The API's health endpoint does not check that migrations have been applied.

Use `METRICS_SCRAPE_TOKEN`, `TEMPO_ENDPOINT` and `SERVICE_NAME` from
[env-contract.md](env-contract.md). Keep secrets out of logs and rendered
configuration commits. Local YAML parsing, alert-rule execution and nginx
source-contract checks pass; Docker/Prometheus runtime configuration and live
trace ingestion/query still require CI/staging or deployment evidence.
