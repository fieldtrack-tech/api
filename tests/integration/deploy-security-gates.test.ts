import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function workflow(file: string): string {
  return readFileSync(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), "utf8")
    .replaceAll("\r\n", "\n");
}

describe("API release boundaries", () => {
  const ci = workflow("pr");
  const deploy = workflow("deploy");
  const release = ci.slice(ci.indexOf("\n  release:"));

  it("requires same-run application, analysis and image validation for automatic and manual releases", () => {
    expect(ci).toContain("uses: ./.github/workflows/codeql.yml");
    expect(ci).toContain("needs: [validate, analysis, image]");
    for (const result of ["VALIDATE", "ANALYSIS", "IMAGE"]) {
      expect(ci).toContain(`"$${result}" == success`);
    }
    expect(release).toContain("needs.ci.result == 'success'");
    expect(release).toContain("github.event_name == 'push' && !github.event.deleted");
    expect(release).toContain("github.event_name == 'workflow_dispatch' && inputs.deploy");
    for (const gate of [release, deploy]) {
      expect(gate).toContain("github.ref == 'refs/heads/master'");
      expect(gate).toContain("vars.PRODUCTION_DEPLOY_ENABLED == 'true'");
    }
    expect(ci + deploy).not.toMatch(/workflow_run:|schedule:|continue-on-error: true/);
    expect(deploy).toContain("environment: Production");
    expect(deploy).toContain('[[ "$current" == "$GITHUB_SHA" ]]');
    expect(deploy).not.toContain("--rollback");
  });

  it("scans before exporting, then publishes and attests the same image without rebuilding", () => {
    const scan = ci.indexOf("uses: aquasecurity/trivy-action@");
    expect(scan).toBeGreaterThan(ci.indexOf("docker build "));
    expect(ci.indexOf("docker save ")).toBeGreaterThan(scan);
    expect(ci).toContain("vuln-type: os,library");
    expect(ci).toContain("severity: HIGH,CRITICAL");
    expect(ci).toContain("ignore-unfixed: false");
    expect(ci).toContain('exit-code: "1"');
    expect(deploy).not.toContain("docker build ");
    expect(deploy).toContain('docker pull "$IMAGE@$digest"');
    expect(deploy).toContain("subject-digest: ${{ steps.publish.outputs.digest }}");
    expect(deploy).toContain('bash scripts/deploy-ssh.sh "$GITHUB_SHA" "$DIGEST"');
  });

  it("keeps credentials out of validation and prevents maintenance from changing branches", () => {
    const maintenance = workflow("update-base-images");
    expect(maintenance).not.toMatch(/contents: write|git push|skip ci/);
    expect(ci + workflow("codeql")).not.toContain("secrets.");
    for (const step of (ci + deploy + maintenance + workflow("codeql")).matchAll(/uses: ([^\s]+)@([^\s]+)/g)) {
      expect(step[2]).toMatch(/^[0-9a-f]{40}$/);
    }
  });
});
