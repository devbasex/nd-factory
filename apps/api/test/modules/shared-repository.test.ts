import type { ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { human, id, INC, MCH, OWNER, PRJ, TEAM, world } from "./world.ts";

// 同じリポジトリが同じチームの 2 つのプロジェクトにあるとき（#775）。文書は documents.test.ts にある

const MATERIAL: ApprovalMaterial = { summary: "外部の IdP に任せる", design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] };
const SECOND = id("prj", 3);

function sharedWorld() {
  const w = world();
  w.machine(MCH, OWNER, { containers: "ready" });
  w.project(SECOND, TEAM);
  [["acme/api", true], ["acme/Web", false]].forEach(([github_repo, primary], k) =>
    w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 20 + k), project_id: SECOND, github_repo: String(github_repo), installation_id: 1001, primary: primary === true, added_at: "2026-12-01T00:00:00.000Z" })),
  );
  return w;
}

describe("2 つのプロジェクトにある同じリポジトリ（#775）", () => {
  it("セッションと承認は、始めるときに選んだプロジェクトのものになる", async () => {
    const w = sharedWorld();
    const me = human(OWNER);
    for (const project_id of [PRJ, SECOND]) {
      const started = await w.call(me, "session_containers.create", { project_id, machine_id: MCH, repository: "acme/web" });
      expect(started).toMatchObject({ ok: true });
      const session_id = started.item["session_id"] as Id<"ses">;
      expect((await w.read(me, "session_containers.list", {})).items).toContainEqual(expect.objectContaining({ session_id, project_id, repository: "acme/Web" }));

      expect(await w.requestApproval({ container_id: session_id, repository: "acme/web", issue: 12, pr: null, step: "approve_requirement", what: "絞り込みを作ってよいか", digest: "d".repeat(64), material: MATERIAL })).toBe("recorded");
      const approvals = (await w.read(me, "approvals.list", { project_ids: [project_id], state: "waiting" })).items;
      expect(approvals).toEqual([expect.objectContaining({ project_id, place: expect.objectContaining({ container_id: session_id }) })]);
    }
  });
});
