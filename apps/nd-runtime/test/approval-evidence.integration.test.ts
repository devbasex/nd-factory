import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCommandRunner } from "../src/command.ts";
import { COLLECTOR_IMAGE } from "../src/session-image.ts";
import { sessionNames } from "../src/session-containers.ts";
import { createSessionManager } from "../src/session-manager.ts";

// 承認の証拠を、コンテナの中の利用者が書けず、消せず、置き場ごと差し替えられないこと（#2418。ndf-contract.md の「承認の証拠」）。
// セッションのコンテナと同じ権限（--cap-drop ALL・no-new-privileges・利用者 node）のコンテナへ、本物の nd ランタイムの道で証拠を置く。
// 打つには Docker が要る。イメージは ND_SESSION_IMAGE か、利用者 node を持つ node のイメージ

const MACHINE = "mch_00000000-0000-7000-8000-0000000000ab";
const SESSION = `ses_00000000-0000-7000-8000-${randomBytes(6).toString("hex")}`;
const { container } = sessionNames(SESSION, MACHINE);
const DIR = "/opt/nd-session/approvals";
const EVIDENCE = { version: 1, request_id: "d".repeat(64), kind: "release", repository: "acme/web", issue: 12, pull_request: null, head: null, answer: "approved", answered_at: "2026-12-25T00:00:00.000Z" } as const;
const FILE = `${DIR}/${EVIDENCE.request_id}.json`;

const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
const inside = (user: string, script: string) => docker("exec", "--user", user, container, "sh", "-c", script);

describe("承認の証拠の持ち主（本物の Docker）", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "nd-evidence-it-"));
    const image = process.env["ND_SESSION_IMAGE"] ?? COLLECTOR_IMAGE;
    const made = docker("run", "-d", "--init", "--name", container, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "node", "--label", `dev.nd-factory.machine=${MACHINE}`, "--label", `dev.nd-factory.session=${SESSION}`, "--label", "dev.nd-factory.role=session", "--label", `dev.nd-factory.consult-branch=mission/${SESSION}`, "--entrypoint", "sleep", image, "infinity");
    if (made.status !== 0) throw new Error(`コンテナを起こせない: ${made.stderr}`);
    // イメージの置き場。セッションのイメージでは、Dockerfile の COPY が root の 755 で作る（docker exec の umask は 0 のことがある）
    expect(inside("0", "test -d /opt/nd-session || mkdir -m 755 /opt/nd-session").status).toBe(0);
  });
  afterAll(async () => {
    docker("rm", "-f", container);
    await rm(dir, { recursive: true, force: true });
  });

  it("証拠は root のもので、中の利用者は読めるが、書けず、消せず、足せず、置き場ごと差し替えられない", async () => {
    const manager = createSessionManager({
      dir,
      machineId: MACHINE,
      docker: createCommandRunner("docker"),
      collectorName: "nd-relay-collector",
      bundlePath: join(dir, "nd-runtime.mjs"),
      jobs: { place_documents: async () => true, renew_cloud_tokens: async () => true },
      receiveSecrets: async () => [],
      receiveCloudTokens: async () => false,
      receiveHandoff: async () => null,
      forgetCloudTokens: () => undefined,
      deliverSettings: async () => undefined,
      onReport: () => undefined,
      onProblem: () => undefined,
      onOutOfMemory: () => undefined,
    });
    expect(await manager.takesApprovalEvidence(SESSION)).toBe(true);
    expect(await manager.placeApprovalEvidence(SESSION, EVIDENCE)).toBe(true);
    // 置き直しても通る（同じ依頼への答え直し）
    expect(await manager.placeApprovalEvidence(SESSION, EVIDENCE)).toBe(true);

    expect(inside("node", `stat -c '%u:%g %a' ${DIR} ${FILE}`).stdout.trim().split("\n")).toEqual(["0:0 755", "0:0 644"]);
    expect(JSON.parse(inside("node", `cat ${FILE}`).stdout)).toEqual(EVIDENCE);
    for (const attack of [
      `echo x > ${FILE}`,
      `rm -f ${FILE}`,
      `mv ${FILE} /tmp/taken`,
      `chmod 666 ${FILE}`,
      `echo x > ${DIR}/forged.json`,
      `mv ${DIR} /opt/nd-session/old`,
      `rm -rf ${DIR}`,
      `mv /opt/nd-session /opt/old`,
      `ln -sfn /tmp /opt/nd-session`,
    ]) {
      inside("node", attack);
      expect(inside("node", `ls -A ${DIR}`).stdout.trim(), attack).toBe(`${EVIDENCE.request_id}.json`);
      expect(JSON.parse(inside("node", `cat ${FILE}`).stdout), attack).toEqual(EVIDENCE);
    }
  });
});
