import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Queue, QueueEvents } from "bullmq";

// Only a disposable GitHub runner may seed data, publish ports and run workers.
assert.equal(process.env.GITHUB_ACTIONS, "true", "requires an isolated Actions runner");
const image = process.argv[2];
assert.match(image, /^fieldtrack-api:[a-f0-9]{40}$/);
const local = JSON.parse(execFileSync("supabase", ["status", "-o", "json"], { encoding: "utf8" }));
assert.equal(local.API_URL, "http://127.0.0.1:54321");
assert.ok(local.PUBLISHABLE_KEY?.startsWith("sb_publishable_"), "local publishable key missing");
assert.ok(local.SECRET_KEY?.startsWith("sb_secret_"), "local secret key missing");
const runtime = {
  APP_ENV: "ci", NODE_ENV: "production", CONFIG_VERSION: "1", PORT: "3000",
  FRONTEND_BASE_URL: "http://localhost:3000", API_BASE_URL: "http://localhost:3000",
  APP_BASE_URL: "http://localhost:3000", CORS_ORIGIN: "http://localhost:3000",
  SUPABASE_URL: local.API_URL, SUPABASE_PUBLISHABLE_KEY: local.PUBLISHABLE_KEY,
  SUPABASE_SECRET_KEY: local.SECRET_KEY, REDIS_URL: "redis://redis:6379",
  METRICS_SCRAPE_TOKEN: randomUUID(), OTEL_SDK_DISABLED: "true", WORKERS_ENABLED: "true",
};
Object.assign(process.env, runtime);
const { supabaseServiceClient: service, createSupabaseAuthClient } = await import("../dist/config/supabase.js");
const { verifySupabaseToken } = await import("../dist/auth/jwtVerifier.js");

async function checked(operation) {
  const { data, error } = await operation;
  if (error) throw new Error(`${error.code ?? error.name}: ${error.message}`);
  return data;
}

async function verifyAuthAndStorage() {
  const email = `ci-${randomUUID()}@example.com`;
  const password = randomUUID();
  const { user } = await checked(service.auth.admin.createUser({ email, password, email_confirm: true }));
  const anon = createSupabaseAuthClient();
  const auth = createSupabaseAuthClient();
  const pending = await checked(auth.auth.signInWithPassword({ email, password }));
  assert.equal((await verifySupabaseToken(pending.session.access_token)).role, "authenticated");

  // Positive control: a real row exists and is readable with the privileged key.
  const intent = await checked(service.from("queue_retry_intents").insert({
    queue_name: "ci", job_key: randomUUID(), payload: {},
  }).select("id").single());
  for (const client of [anon, auth]) {
    const { data, error } = await client.from("queue_retry_intents").select("id").eq("id", intent.id);
    if (error) {
      assert.equal(error.code, "42501", error.message);
      assert.match(error.message, /permission denied for table queue_retry_intents/i);
    } else {
      assert.deepEqual(data, [], "a public client read a service-only row");
    }
  }
  await checked(service.from("queue_retry_intents").delete().eq("id", intent.id));
  const { id: organizationId } = await checked(service.from("organizations").insert({ name: "CI" }).select("id").single());
  await checked(service.from("users").insert({ id: user.id, organization_id: organizationId, email, role: "EMPLOYEE" }));
  const { id: employeeId } = await checked(service.from("employees")
    .select("id").eq("user_id", user.id).eq("organization_id", organizationId).single());
  const { session } = await checked(auth.auth.signInWithPassword({ email, password }));
  const claims = await verifySupabaseToken(session.access_token);
  assert.equal(claims.sub, user.id);
  assert.equal(claims.role, "EMPLOYEE");
  assert.equal(claims.org_id, organizationId);
  assert.equal(claims.employee_id, employeeId);
  assert.equal((await checked(auth.auth.getUser(session.access_token))).user.id, user.id);

  const bucket = "attendance-selfies";
  const path = `${organizationId}/${employeeId}/${randomUUID()}.jpg`;
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  assert.equal((await checked(service.storage.getBucket(bucket))).public, false);
  await checked(service.storage.from(bucket).upload(path, bytes, { contentType: "image/jpeg" }));
  const photo = await checked(service.storage.from(bucket).download(path));
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), bytes);
  const denied = await fetch(`${local.API_URL}/storage/v1/object/${bucket}/${path}`, {
    headers: { apikey: local.PUBLISHABLE_KEY },
  });
  assert.ok([400, 401, 403, 404].includes(denied.status), `private object returned ${denied.status}`);
  await denied.body?.cancel();
  return { organizationId, employeeId, path };
}

function docker(...args) {
  return execFileSync("docker", args, {
    encoding: "utf8", timeout: 120_000,
    env: { ...process.env, SUPABASE_URL: "http://host.docker.internal:54321" },
  }).trim();
}

async function waitForReconciliation() {
  const endpoint = "http://127.0.0.1:3000";
  for (let i = 0; i < 45; i++) {
    await delay(1000);
    let health;
    try {
      health = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(3000) });
    } catch (error) {
      if (error.cause?.code === "ECONNREFUSED") continue;
      throw error;
    }
    await health.body?.cancel();
    if (!health.ok) continue;
    const metrics = await fetch(`${endpoint}/metrics`, {
      headers: { Authorization: `Bearer ${runtime.METRICS_SCRAPE_TOKEN}` }, signal: AbortSignal.timeout(5000),
    });
    assert.equal(metrics.status, 200);
    const last = (await metrics.text()).match(/^snapshot_reconciliation_last_success_timestamp_seconds (\S+)/m);
    if (Number(last?.[1]) > Date.now() / 1000 - 120) return;
  }
  throw new Error("The API did not expose a successful startup reconciliation");
}

const connection = { host: "127.0.0.1", port: 6379 };

async function verifyQueueProbes() {
  const ping = await fetch("http://127.0.0.1:3000/debug/redis", { signal: AbortSignal.timeout(5000) });
  assert.equal(ping.status, 200);
  assert.deepEqual(await ping.json(), { status: "ok", redis: "PONG" });

  const names = ["distance-engine", "analytics", "webhook-delivery", "snapshot-engine"];
  for (const name of names) {
    const queue = new Queue(name, { connection });
    try {
      assert.ok(await queue.getWorkersCount() > 0, `No worker registered for ${name}`);
    } finally {
      await queue.close();
    }
  }
  const ready = await fetch("http://127.0.0.1:3000/ready", { signal: AbortSignal.timeout(5000) });
  const { checks } = await ready.json();
  assert.equal(ready.status, 200, JSON.stringify(checks));
  assert.equal(checks.redis, "ok");
  assert.equal(checks.bullmq, "ok");
  assert.equal(checks.workers.active, names.length);
}

async function verifyWorker({ organizationId, employeeId, path }) {
  // Seed after initial reconciliation so that only the job can refresh this fix.
  const { id: sessionId } = await checked(service.from("attendance_sessions").insert({
    organization_id: organizationId, employee_id: employeeId, selfie_path: path,
    checkin_at: new Date(Date.now() - 60_000).toISOString(),
  }).select("id").single());
  const latitude = 13.125;
  const longitude = 77.5;
  const recordedAt = new Date(Date.now() - 2000).toISOString();
  await checked(service.from("gps_locations").insert({
    organization_id: organizationId, employee_id: employeeId, session_id: sessionId,
    latitude, longitude, accuracy: 5, recorded_at: recordedAt,
  }));
  const queue = new Queue("snapshot-engine", { connection });
  const events = new QueueEvents("snapshot-engine", { connection });
  try {
    await events.waitUntilReady();
    const job = await queue.add("snapshot", {
      type: "LOCATION_UPDATE", organizationId, employeeId, sessionId, latitude, longitude, recordedAt,
    });
    await job.waitUntilFinished(events, 30_000);
    assert.equal(await job.getState(), "completed");
    const state = await checked(service.from("employee_last_state").select("*")
      .eq("employee_id", employeeId).eq("organization_id", organizationId).single());
    assert.equal(state.last_session_id, sessionId);
    assert.equal(state.is_checked_in, true);
    assert.equal(state.last_latitude, latitude);
    assert.equal(state.last_longitude, longitude);
    assert.equal(Date.parse(state.last_location_at), Date.parse(recordedAt));
    const active = await checked(service.from("active_users").select("session_id")
      .eq("employee_id", employeeId).eq("organization_id", organizationId).single());
    assert.equal(active.session_id, sessionId);
  } finally {
    await Promise.all([events.close(), queue.close()]);
  }
}

const fixture = await verifyAuthAndStorage();
const network = docker("network", "create", "api_network");
try {
  const redis = docker("run", "-d", "--network", "api_network", "--name", "redis", "-p", "127.0.0.1:6379:6379",
    "redis:7-alpine@sha256:e4ee3e03ce8f75471f40937a7c6b2b0e500390b6812fcdf5cb32c01295ded446");
  try {
    const api = docker("run", "-d", "--network", "api_network", "--name", "api-blue",
      "--add-host", "host.docker.internal:host-gateway", "-p", "127.0.0.1:3000:3000",
      ...Object.keys(runtime).flatMap(key => ["-e", key]), image);
    try {
      await waitForReconciliation();
      docker("exec", api, "/nodejs/bin/node", "/app/healthcheck.js");
      docker("run", "--rm", "--network", "api_network", image, "--input-type=module", "-e", `
        const response = await fetch("http://api-blue:3000/health", { signal: AbortSignal.timeout(5000) });
        if (response.status !== 200) throw new Error("Network health check failed: " + response.status);
      `);
      await verifyQueueProbes();
      await verifyWorker(fixture);
      console.log("Auth hook, ES256, service-only data, private Storage, all four workers, Redis probes, reconciliation and snapshot job passed.");
    } finally {
      docker("rm", "-f", api);
    }
  } finally {
    docker("rm", "-f", redis);
  }
} finally {
  docker("network", "rm", network);
}
