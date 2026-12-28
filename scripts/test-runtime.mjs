import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createSecureContext, getCACertificates } from "node:tls";
import sharp from "sharp";

assert.equal(process.getuid(), 65532);
assert.equal(process.getgid(), 65532);
assert.match(readFileSync("/etc/os-release", "utf8"), /^ID=alpine$/m);
assert.match(readFileSync("/lib/apk/db/installed", "utf8"), /^P:musl$/m);
assert.ok(existsSync("/usr/share/zoneinfo/Asia/Kolkata"));
for (const path of ["/bin/sh", "/bin/busybox", "/sbin/apk", "/usr/local/bin/npm", "/usr/bin/curl"]) {
  assert.ok(!existsSync(path), `Unexpected runtime tool: ${path}`);
}
const require = createRequire(import.meta.url);
assert.throws(() => require.resolve("@fastify/jwt"), { code: "MODULE_NOT_FOUND" });
const ca = getCACertificates("system");
assert.ok(ca.length > 0, "System CA bundle missing");
createSecureContext({ ca });

const jpeg = await sharp({
  create: { width: 16, height: 16, channels: 3, background: "red" },
}).jpeg().toBuffer();
assert.equal((await sharp(jpeg).metadata()).format, "jpeg");
const pixels = await sharp(jpeg).raw().toBuffer();
assert.equal(pixels.length, 16 * 16 * 3);
assert.ok(pixels[0] > 240 && pixels[1] < 10 && pixels[2] < 10);
console.log("Nonroot runtime, APK inventory, system trust and native JPEG processing passed.");
