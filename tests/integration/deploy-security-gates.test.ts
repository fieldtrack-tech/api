import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const workflowPath = new URL("../../.github/workflows/deploy.yml", import.meta.url);

async function workflowStep(name: string): Promise<string> {
  const workflow = await readFile(workflowPath, "utf8");
  const marker = `      - name: ${name}\n`;
  const start = workflow.indexOf(marker);
  if (start < 0) throw new Error(`Missing deploy workflow step: ${name}`);

  const nextStep = workflow.indexOf("\n      - name:", start + marker.length);
  return workflow.slice(start, nextStep < 0 ? workflow.length : nextStep);
}

describe("FT-004 deploy security gates", () => {
  it("leaves recovery to the locked deploy script and only advances existing beta after deployment", async () => {
    const workflow = await readFile(workflowPath, "utf8");
    const sync = await workflowStep("Preserve beta-only commits");

    expect(workflow).not.toContain("deploy.sh --rollback");
    expect(workflow).toMatch(/\n  sync-beta:[\s\S]*?needs: \[build-push, deploy\]/);
    expect(sync).toContain("needs.build-push.outputs.deploy_sha");
    expect(sync).toContain('--method PATCH "$repo/git/refs/heads/beta"');
    expect(sync).toContain("-F force=false");
    expect(sync).not.toContain("always()");
  });

  it("deploys the workflow-run SHA only after its master CodeQL run succeeds", async () => {
    const workflow = await readFile(workflowPath, "utf8");
    const resolveSha = await workflowStep("Resolve deploy SHA");
    const codeQl = await workflowStep("Verify CodeQL deep scan passed");
    const checkout = await workflowStep("Checkout");

    expect(workflow).toContain('workflows: ["CodeQL — Deep Scan (post-merge)"]');
    expect(workflow).toContain("if: github.event_name == 'workflow_dispatch' || github.event.workflow_run.event == 'push'");
    expect(resolveSha).toContain("github.event.workflow_run.head_sha");
    expect(resolveSha).toContain("github.sha");
    expect(codeQl).toContain("if: github.event_name == 'workflow_run'");
    expect(codeQl).toContain('if [ "$BRANCH" != "master" ]');
    expect(codeQl).toContain('if [ "$CONCLUSION" != "success" ]');
    expect(codeQl).toMatch(/exit 1/);
    expect(codeQl).not.toContain("continue-on-error: true");
    expect(checkout).toContain("ref: ${{ steps.sha.outputs.deploy_sha }}");
  });

  it("fails closed unless manual dispatch finds a successful CodeQL run for the exact master SHA", async () => {
    const manualGate = await workflowStep("Verify CodeQL deep scan passed for manual SHA");

    expect(manualGate).toContain("if: github.event_name == 'workflow_dispatch'");
    expect(manualGate).toContain("DEPLOY_SHA: ${{ github.sha }}");
    expect(manualGate).toContain('if [ "$GITHUB_REF" != "refs/heads/master" ]');
    expect(manualGate).toContain("head_sha=$DEPLOY_SHA");
    expect(manualGate).toContain(".head_sha == env.DEPLOY_SHA");
    expect(manualGate).toContain('.head_branch == "master"');
    expect(manualGate).toContain('.conclusion == "success"');
    expect(manualGate).toContain('if [ "$RUN_COUNT" -lt 1 ]');
    expect(manualGate).toMatch(/exit 1/);
    expect(manualGate).not.toContain("continue-on-error: true");
  });

  it("blocks deploy when the pinned Trivy scan finds high or critical OS/library vulnerabilities", async () => {
    const imageScan = await workflowStep("Scan deployable image for high and critical vulnerabilities");

    expect(imageScan).toMatch(/uses: aquasecurity\/trivy-action@[0-9a-f]{40}/);
    expect(imageScan).toContain("scan-type: image");
    expect(imageScan).toContain("fieldtrack-api:${{ steps.meta.outputs.sha_short }}");
    expect(imageScan).toContain("vuln-type: os,library");
    expect(imageScan).toContain("severity: HIGH,CRITICAL");
    expect(imageScan).toContain("ignore-unfixed: false");
    expect(imageScan).toContain('exit-code: "1"');
    expect(imageScan).not.toContain("continue-on-error: true");
  });
});
