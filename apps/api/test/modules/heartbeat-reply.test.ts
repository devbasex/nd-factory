import { describe, expect, it } from "vitest";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { bodyOf, heartbeatBody, newEnv, send, type Env } from "./machine-harness.ts";

// NOTE: 現状固定（#1486 のリファクタリングの前に、ハートビートの応答が任意の欄をどの条件で・どの順で載せるかを固定する）。根拠は仕様でなく今の出力
describe("ハートビートの応答の任意の欄（現状固定）", () => {
  const withFlags = (e: Env, on: boolean): Env => ({
    ...e,
    handler: createMachineHandler(
      e.deps,
      {
        ...createLocalMachineRoutes(e.localDeps),
        hasInputs: async () => on,
        hasAuthLogins: async () => on,
        ndfSettingsViewed: async () => (on ? "pc" : null),
        queueRunViewed: async () => (on ? { session_id: "organizer-1", repo: "acme/app", issue: 1 } : null),
        hasNdfSettingChanges: async () => on,
        hasSecretScans: async () => on,
        hasGithubRequests: async () => on,
        hasSecretTransfers: async () => on,
        containersHeartbeat: async () => on,
        queueOrdersWanted: async () => (on ? [{ session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410", order_id: "01935b4e-7c2a-7d10-8f3e-000000000d01", repo: "app", github: "acme/app", names: ["#2", "#1"] }] : []),
      },
      createApprovalMachineRoutes({ github: null }),
    ),
  });

  it("どの印も立つときは、決まった順に載せる", async () => {
    const e = await newEnv({ machine: { owner_name: "acme-owner" } });
    const body = bodyOf(await send(withFlags(e, true), { body: heartbeatBody({}, e.key) }));
    expect(Object.keys(body)).toEqual([
      "request_interval_seconds",
      "token",
      "socket_url",
      "owner_name",
      "has_inputs",
      "has_session_instructions",
      "has_auth_logins",
      "ndf_settings_viewed",
      "queue_run_viewed",
      "queue_orders_wanted",
      "has_ndf_setting_changes",
      "has_secret_scans",
      "has_github_requests",
      "has_secret_transfers",
      "shared_document_places",
      "session_numbers",
      "session_projects",
      "feature_flags",
      "ndf_features",
      "concurrency",
    ]);
    expect(body).toMatchObject({
      owner_name: "acme-owner",
      has_inputs: true,
      has_session_instructions: true,
      has_auth_logins: true,
      ndf_settings_viewed: "pc",
      queue_run_viewed: { session_id: "organizer-1", repo: "acme/app", issue: 1 },
      queue_orders_wanted: [{ repo: "app", github: "acme/app", names: ["#2", "#1"] }],
      has_ndf_setting_changes: true,
      has_secret_scans: true,
      has_github_requests: true,
      has_secret_transfers: true,
    });
  });

  it("どの印も立たないときは、印の欄を載せない", async () => {
    const e = await newEnv({ machine: { owner_name: "acme-owner" } });
    const body = bodyOf(await send(withFlags(e, false), { body: heartbeatBody({}, e.key) }));
    expect(Object.keys(body)).toEqual(["request_interval_seconds", "token", "socket_url", "owner_name", "shared_document_places", "session_numbers", "session_projects", "feature_flags", "ndf_features", "concurrency"]);
  });
});
