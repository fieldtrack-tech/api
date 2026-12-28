/**
 * env-setup.ts — sets required environment variables before any project
 * module is imported. Vitest's setupFiles run as a side effect before each
 * test file, so assignments here take effect before env.ts processes them.
 *
 * APP_ENV=test skips production-only safety checks (METRICS_SCRAPE_TOKEN,
 * CORS_ORIGIN, etc.) in the Zod superRefine guards in env.ts.
 *
 * Values are always overwritten so developer or CI credentials cannot leak
 * into routine tests.
 */
const setTestValue = (name: string, value: string): void => {
  process.env[name] = value;
};

process.env["APP_ENV"] = "test";
process.env["NODE_ENV"] = "test";
process.env["CONFIG_VERSION"] = "1";
process.env["PORT"] = "3001";
setTestValue("APP_BASE_URL", "");
setTestValue("API_BASE_URL", "");
setTestValue("FRONTEND_BASE_URL", "");
setTestValue("SUPABASE_URL", "https://placeholder.supabase.co");
setTestValue("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test_fixture");
setTestValue("SUPABASE_SECRET_KEY", "sb_secret_test_fixture");
setTestValue("SUPABASE_ANON_KEY", "");
setTestValue("SUPABASE_SERVICE_ROLE_KEY", "");
setTestValue("REDIS_URL", "redis://127.0.0.1:6379");
setTestValue("TEMPO_ENDPOINT", "http://127.0.0.1:4318");
setTestValue("CORS_ORIGIN", "http://localhost:3000");
setTestValue("METRICS_SCRAPE_TOKEN", "");
setTestValue("SERVICE_NAME", "fieldtrack-api-test");
setTestValue("GITHUB_SHA", "");
setTestValue("BODY_LIMIT_BYTES", "1000000");
setTestValue("REQUEST_TIMEOUT_MS", "30000");
setTestValue("MAX_QUEUE_DEPTH", "1000");
setTestValue("WEBHOOK_DLQ_MAX_SIZE", "10000");
setTestValue("WEBHOOK_DLQ_RETENTION_DAYS", "30");
setTestValue("WEBHOOK_MAX_PAYLOAD_BYTES", "262144");
setTestValue("MAX_POINTS_PER_SESSION", "50000");
setTestValue("MAX_SESSION_DURATION_HOURS", "168");
setTestValue("WORKER_CONCURRENCY", "1");
setTestValue("ANALYTICS_WORKER_CONCURRENCY", "5");
setTestValue("WEBHOOK_WORKER_CONCURRENCY", "5");
setTestValue("WORKERS_ENABLED", "false");
// Disable OTel SDK in tests — prevents network dial-out and import-time
// side effects caused by sdk.start() during module loading.
process.env["OTEL_SDK_DISABLED"] = "true";
