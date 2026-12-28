const bootstrapEnvDefaults: Record<string, string> = {
  CONFIG_VERSION: "1",
  APP_ENV: "ci",
  NODE_ENV: "production",
  PORT: "3000",
  APP_BASE_URL: "http://localhost:3000",
  API_BASE_URL: "http://localhost:3000",
  FRONTEND_BASE_URL: "http://localhost:3000",
  CORS_ORIGIN: "http://localhost:3000",
  REDIS_URL: "redis://127.0.0.1:6379",
  WORKERS_ENABLED: "false",
  METRICS_SCRAPE_TOKEN: "dummy",
  SUPABASE_URL: "https://ci-bootstrap.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_ci_bootstrap",
  SUPABASE_SECRET_KEY: "sb_secret_ci_bootstrap",
  TEMPO_ENDPOINT: "http://127.0.0.1:4318",
  OTEL_SDK_DISABLED: "true",
};

for (const [key, value] of Object.entries(bootstrapEnvDefaults)) {
  process.env[key] = value;
}
delete process.env["SUPABASE_ANON_KEY"];
delete process.env["SUPABASE_SERVICE_ROLE_KEY"];

async function main(): Promise<void> {
  const { buildApp } = await import("../src/app.js");
  const app = await buildApp();
  try {
    await app.ready();
    app.log.info("CI bootstrap check passed: Fastify app initialized cleanly");
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error("CI bootstrap check failed", error);
  process.exit(1);
});
