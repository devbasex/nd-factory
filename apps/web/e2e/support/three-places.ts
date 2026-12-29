import { listOf, type LocalWorld, machineRow, newWorld, sessionRow } from "./local-server.ts";
import { SELF } from "./network.ts";

// 3 つのコンテナの作り物の世界。同じ名前のラッパーが別の置き場にあり、1 つ目には 2 つのオーガナイザーがある。
// local-machines.spec.ts と、単体テストの apps/web/test/machines-app.test.tsx が使う

export type Row = Record<string, unknown>;

export const threePlaces = (machine: Row = {}): LocalWorld =>
  newWorld({
    machine: machineRow({ paused: true, quota_state: "storage_full", runtime_outdated: true, min_runtime_version: "0.2.0", ...machine }),
    others: [
      sessionRow({ session_id: "organizer-2", name: `acme-second-${"x".repeat(80)}` }),
      sessionRow({ session_id: "organizer-3", container_id: "dev-1-a1b2c3", place: { name: "dev-1" }, place_state: "running" }),
      sessionRow({ session_id: "run-7", container_id: "dev-1-a1b2c3", place: { name: "dev-1" }, place_state: "running", name: "acme-run-7", role: "conductor" }),
      sessionRow({ session_id: "organizer-4", container_id: "dev-2-d4e5f6", place: { name: "dev-2" }, place_state: "stopped", name: "acme-old" }),
    ],
    replies: {
      "projects.list": listOf([]),
      // 席を持つチームが 0 件だと、R2 がチームの作成ダイアログを開いて行を押せない
      "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner", version: 1 }]),
      "users.get": { ok: true, item: SELF },
      "notification_targets.list": listOf([]),
      "machine_downloads.list": listOf([{ url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" }]),
    },
  });
