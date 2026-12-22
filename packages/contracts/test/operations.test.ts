import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { isPending, itemReasonsOf, okItem, type OperationDef } from "../src/operation.ts";
import { indexOperations, OPERATIONS, operationByName, operationByRoute } from "../src/operations/index.ts";
import { IDEMPOTENT, ownedBy } from "../src/operations/marks.ts";

// 形を書いた操作。ほかは受け持つ子が形を書くまで形の未定
const SHAPED: readonly string[] = [
  "sessions.create",
  "sessions.delete",
  "users.update",
  "login_links.create",
  "logins.create",
  "teams.list",
  "projects.list",
  "waiting_counts.get",
  "organizers.list",
  "organizers.get",
  "organizers.create",
  "organizers.close",
  "organizers.resume",
  "organizer_messages.list",
  "organizer_messages.create",
  "organizer_messages.withdraw",
  "approvals.list",
  "approvals.get",
  "approvals.answer",
  "projects.get",
  "projects.create",
  "projects.update",
  "shared_document_places.update",
  "cloud_federations.update",
  "github_installations.list",
  "github_installations.start",
  "github_installations.verify",
  "github_installations.link",
  "repositories.list",
  "repositories.get",
  "repositories.add",
  "repositories.update",
  "repositories.remove",
  "documents.list",
  "documents.get",
  "documents.search",
  "documents.history",
  "ndf_homes.list",
  "work_repositories.create",
  "themes.list",
  "themes.get",
  "project_transfers.create",
  "project_transfers.delete",
  "projects.archive",
  "teams.get",
  "teams.create",
  "teams.update",
  "seats.list",
  "seats.update",
  "seats.delete",
  "seats.leave",
  "teams.delete",
  "invitations.list",
  "invitations.create",
  "invitations.accept",
  "invitations.delete",
  "project_transfers.list",
  "project_transfers.accept",
  "usage_records.list",
  "issue_candidates.list",
  "usage.get",
  "allowed_domains.list",
  "allowed_domains.create",
  "allowed_domains.delete",
  "notices.list",
  "notices.mark_read",
  "notification_targets.list",
  "notification_targets.create",
  "notification_targets.update",
  "notification_targets.test",
  "notification_targets.delete",
  "users.get",
  "logins.delete",
  "users.delete",
  "delegations.list",
  "delegations.create",
  "delegations.revoke",
  "machines.list",
  "machines.create",
  "machines.delete",
  "machine_teams.update",
  "machine_concurrency.update",
  "machine_runtime.update",
  "machine_auto_update.update",
  "machine_registrations.get",
  "machine_registrations.create",
  "machine_registrations.confirm_code",
  "machine_downloads.list",
  "local_sessions.list",
  "local_messages.list",
  "local_inputs.list",
  "local_inputs.create",
  "local_input_images.create",
  "local_inputs.withdraw",
  "local_inputs.interrupt",
  "session_containers.list",
  "session_queues.list",
  "run_talk_messages.list",
  "session_handoffs.list",
  "session_containers.create",
  "session_containers.stop",
  "session_containers.resume",
  "session_containers.restart",
  "session_containers.rename",
  "session_containers.delete",
  "session_runs.continue",
  "session_runs.dismiss",
  "session_queue_items.dismiss",
  "session_queue_order.update",
  "consultations.create",
  "consultations.push",
  "consultations.hand",
  "consultation_diffs.list",
  "session_editors.open",
  "session_editors.close",
  "session_editors.extend",
  "github_requests.list",
  "github_requests.answer",
  "ndf_auths.get",
  "ndf_auths.delete",
  "ndf_auths.update",
  "ndf_auth_logins.create",
  "ndf_auth_logins.code",
  "ndf_auth_logins.cancel",
  "dev_containers.list",
  "dev_containers.update",
  "ndf_settings.list",
  "ndf_setting_changes.get",
  "ndf_setting_changes.create",
  "ndf_setting_changes.withdraw",
  "ndf_setting_pulls.create",
  "secrets.list",
  "secrets.create",
  "secrets.update",
  "secrets.delete",
  "session_secrets.list",
  "session_secrets.give",
  "session_clouds.list",
  "given_secrets.list",
  "secret_scans.list",
  "secret_scans.create",
  "secret_transfers.list",
  "secret_transfers.create",
  "setting_plans.list",
  "setting_plans.apply",
  "setting_plans.revert",
  "spend_caps.update",
  "audit_records.list",
  "feature_flags.get",
  "saas_flags.list",
  "saas_flags.update",
  "saas_owners.list",
  "saas_owners.add",
  "saas_owners.remove",
  "saas_audit_records.list",
];

// 操作の表を、人が読める期待の表（fixtures/operations-table.md）と照らす

const EXPECTED_MD = readFileSync(new URL("./fixtures/operations-table.md", import.meta.url), "utf8");

// 見出しの次から、次の見出しまでの表の行（表の頭と区切りを除く）
function section(heading: string): string[] {
  const body = EXPECTED_MD.split(/^## /m).find((part) => part.startsWith(`${heading}\n`));
  if (body === undefined) throw new Error(`operations-table.md の節が見つからない: ${heading}`);
  return body.split("\n").filter((l) => l.startsWith("| ")).slice(2);
}

function cells(line: string): string[] {
  return line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

function backticks(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");
}

type UserRow = {
  name: string;
  route: string;
  features: string[];
  humanOnly: OperationDef["humanOnly"];
  mcpRead: string | null;
  access: OperationDef["access"];
  delegationKind: OperationDef["delegationKind"];
  allOrNothing: boolean;
};

const USER_ROWS: UserRow[] = section("利用者向けの操作").map((l) => {
    const [name, route, features, mcp, human, rw] = cells(l);
    const mcpRead = /^依頼と材料の読み出しだけ（`([^`]+)`）/.exec(mcp ?? "")?.[1] ?? null;
    const kind = /^(?:読む|書く)（(read|run|manage)/.exec(rw ?? "")?.[1] ?? null;
    return {
      name: backticks(name ?? "")[0] ?? "",
      route: backticks(route ?? "")[0] ?? "",
      features: (features ?? "").split("・"),
      humanOnly: human === "`human_only`" ? "always" : human === "—" ? "never" : "per_item",
      mcpRead,
      access: (rw ?? "").startsWith("読む") ? "read" : "write",
      delegationKind: kind as OperationDef["delegationKind"],
      allOrNothing: (rw ?? "").includes("全部か無か"),
    };
  });

const SELF_ROUTES: string[] = section("自分向けのルート").map((l) => backticks(cells(l)[0] ?? "")[0] ?? "");

// 受け持つ子の表: エンティティ（`x.*`）・名前（`x.y`）・自分向けの受け口の語から子の番号を引く
const OWNER_ROWS = section("受け持つ課題").map((l) => {
    const [ops, owner] = cells(l);
    const endpoints = [
      ...(ops?.includes("手元のマシン向け") ? ["machine"] : []),
    ];
    return { refs: backticks(ops ?? ""), endpoints, owner: owner ?? "" };
  });

// 自分向けのルートは、表がルートの path を挙げた行（オーガナイザーのルート）を先に引き、無ければ受け口の語の行を引く
function expectedOwner(op: OperationDef): string | undefined {
  const row =
    op.endpoint === "user"
      ? OWNER_ROWS.find((r) => r.refs.some((ref) => ref === op.name || ref === `${op.entity}.*`))
      : (OWNER_ROWS.find((r) => r.refs.includes(op.route)) ?? OWNER_ROWS.find((r) => r.endpoints.includes(op.endpoint)));
  return row?.owner.split("（")[0];
}

const IDEMPOTENT_NAMED = section("冪等キーを持つ操作").flatMap(backticks);

const userOps = OPERATIONS.filter((op) => op.endpoint === "user");
const selfOps = OPERATIONS.filter((op) => op.endpoint !== "user");

describe("OPERATIONS", () => {
  it("利用者向けの 156 と自分向けの 32 を登録する", () => {
    expect(USER_ROWS).toHaveLength(156);
    expect(SELF_ROUTES).toHaveLength(32);
    expect(userOps).toHaveLength(156);
    expect(selfOps).toHaveLength(32);
    expect(OPERATIONS).toHaveLength(188);
  });

  it("全体の設計の一覧の順に、利用者向け・自分向けの順で並ぶ", () => {
    expect(OPERATIONS.map((op) => op.route)).toEqual([...USER_ROWS.map((r) => r.route), ...SELF_ROUTES]);
  });

  it("利用者向けの操作の印が一覧の表と一致する", () => {
    const actual = userOps.map((op) => ({
      name: op.name,
      route: op.route,
      features: [...op.features],
      humanOnly: op.humanOnly,
      mcpRead: op.mcpRead,
      access: op.access,
      delegationKind: op.delegationKind,
      allOrNothing: op.allOrNothing !== null,
    }));
    expect(actual).toEqual(USER_ROWS);
  });

  it("自分向けの HTTP のルートは受け口が頭の名前を持ち、機能と委任の種類を持たない", () => {
    for (const op of selfOps) {
      expect(op.route).toBe(`/v1/${op.name.replaceAll(".", "/")}`);
      expect(op.name.startsWith(`${op.endpoint}.`)).toBe(true);
      expect(op.features).toEqual([]);
      expect(op.delegationKind).toBeNull();
      expect(op.humanOnly).toBe("never");
      expect(op.ownerOnly).toBe(false);
    }
    // 自分向けの経路の読み書きは動詞で決めない。答えの受け取りは送達の状態を記す書き込み
    expect(selfOps.filter((op) => op.access !== "write").map((op) => op.name)).toEqual([]);
    expect(new Set(selfOps.map((op) => op.endpoint))).toEqual(new Set(["machine"]));
  });

  it("名前と経路が重ならない", () => {
    expect(new Set(OPERATIONS.map((op) => op.name)).size).toBe(OPERATIONS.length);
    expect(new Set(OPERATIONS.map((op) => op.route)).size).toBe(OPERATIONS.length);
  });

  // I14 の照合の対象は F1〜F20・F24・F25（docs/nd-factory/design.md の機能一覧）。F9・F10・F13 はやめた機能で（#632）、F17 も廃した（#1226）。F21〜F23 は操作を持たない。F27 は手元の会話を読む操作（#399）、F28 は手元の問いに答える操作（#400）、F30 はセッションのコンテナの操作（#617）、F31 はセッションのキューを読む操作（#625）と止まった実行の操作（#865・#974）と順番待ちの並び順の操作（#1580）と実行の会話の履歴を読む操作（#1458）、F33 はコマンド 1 つの登録の操作（#619）、F35 は使用するチームと同時実行の上限の操作（#620・#628）、F34 は NDF の認証の操作（#626）、F38 は文書ビューアの操作（#721）、F39 は ndf設定を読む操作（#752）、F40 は開発コンテナの一覧を読む操作（#792）、F43 は ndf-home のリポジトリの登録とテーマを読む操作（#813）、F44 はシークレットの操作（#754）、F46 はフィーチャートグルの操作（#1750）、F47 は SaaS 管理の操作（#1751）
  it("やめた F9・F10・F13・F17 を除く F1〜F20・F24・F25 のどれもが操作の表の機能にあり、ほかの機能を持たない", () => {
    const features = new Set(OPERATIONS.flatMap((op) => op.features));
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 14, 15, 16, 18, 19, 20, 24, 25]) expect(features.has(`F${n}`)).toBe(true);
    expect([...features].every((f) => /^F([1-8]|1[1245689]|20|24|25|27|28|30|31|33|34|35|38|39|40|43|44|46|47)$/.test(f))).toBe(true);
  });

  it("読み出しのツールは表にある、`human_only` でない読む操作を指す", () => {
    for (const op of OPERATIONS.filter((o) => o.mcpRead !== null)) {
      const read = operationByName(op.mcpRead ?? "");
      expect(read?.access).toBe("read");
      expect(read?.humanOnly).toBe("never");
    }
  });

  it("受け持つ子が操作の一覧の受け持つ子の表と一致する", () => {
    for (const op of OPERATIONS) expect([op.name, op.owner]).toEqual([op.name, expectedOwner(op)]);
  });

  it("形を書いた操作のほかは、要素と結果の形が受け持つ子の形の未定", () => {
    for (const op of OPERATIONS) {
      if (SHAPED.includes(op.name)) {
        expect([op.name, isPending(op.item), isPending(op.result)]).toEqual([op.name, false, false]);
        continue;
      }
      expect(isPending(op.item) && op.item.owner).toBe(op.owner);
      expect(isPending(op.result) && op.result.owner).toBe(op.owner);
    }
  });

  it("行の作り手は、形を渡すと形の決まった行を、渡さなければ形の未定の行を作る", () => {
    const { read, write } = ownedBy("#9");
    const item = z.strictObject({ id: z.string() });
    const result = okItem(z.strictObject({ id: z.string() }));
    const shaped = read("fixture_notes.get", ["F1"], { item, result });
    expect([shaped.item, shaped.result, shaped.owner, shaped.delegationKind]).toEqual([item, result, "#9", "read"]);
    const written = write("fixture_notes.create", ["F1"], "run", IDEMPOTENT, {
      item,
      result,
      sameTarget: "item",
      examples: { normal: [{ ok: true, item: { id: "a" } }] },
    });
    expect([written.idempotencyKey, written.examples?.normal, written.sameTarget]).toEqual([true, [{ ok: true, item: { id: "a" } }], "item"]);
    const pending = read("fixture_notes.list", ["F1"]);
    expect([isPending(pending.item), isPending(pending.result)]).toEqual([true, true]);
  });

  it("全部か無かは projects.create（5）と repositories.add（19）だけ", () => {
    const marked = OPERATIONS.filter((op) => op.allOrNothing !== null).map((op) => [op.name, op.allOrNothing?.maxItems]);
    expect(marked).toEqual([
      ["projects.create", 5],
      ["repositories.add", 19],
    ]);
  });

  it("冪等キーの決まりが名を挙げる操作は冪等キーを持ち、新しいものを作る操作も持つ", () => {
    expect(IDEMPOTENT_NAMED.length).toBeGreaterThan(0);
    for (const name of IDEMPOTENT_NAMED) expect([name, operationByName(name)?.idempotencyKey]).toEqual([name, true]);
    for (const op of userOps.filter((o) => o.verb === "create" || o.verb === "add")) expect([op.name, op.idempotencyKey]).toEqual([op.name, true]);
    // 招待を受けると新しい席を作るため、create・add でなくても鍵を持つ
    expect(operationByName("invitations.accept")?.idempotencyKey).toBe(true);
    for (const op of OPERATIONS.filter((o) => o.access === "read")) expect(op.idempotencyKey).toBe(false);
  });

  it("持ち主だけの操作は席の役割ごとの操作の持ち主だけの組の書き込み", () => {
    const ownerOnly = OPERATIONS.filter((op) => op.ownerOnly).map((op) => op.name);
    expect(ownerOnly).toEqual([
      "teams.update",
      "seats.update",
      "seats.delete",
      "teams.delete",
      "invitations.create",
      "invitations.delete",
      "projects.create",
      "projects.update",
      "shared_document_places.update",
      "cloud_federations.update",
      "github_installations.start",
      "github_installations.verify",
      "github_installations.link",
      "repositories.add",
      "repositories.update",
      "repositories.remove",
      "project_transfers.create",
      "project_transfers.accept",
      "project_transfers.delete",
      "projects.archive",
      "work_repositories.create",
      "spend_caps.update",
    ]);
    expect(OPERATIONS.filter((op) => op.ownerOnly).every((op) => op.access === "write")).toBe(true);
  });

  // 最後の持ち主を拒む 409 last_owner は、席の役割を変える・席を外す・自分の席を外す・退会する 4 操作だけが返す（docs/nd-factory/detail/users-and-teams.md の「持ち主を 0 人にしない」）
  it("last_owner（409）は seats.update と seats.delete と seats.leave と users.delete だけが持ち、既存の失敗も残る", () => {
    const LAST_OWNER_OPS = ["users.delete", "seats.update", "seats.delete", "seats.leave"];
    const failuresOf = (op: OperationDef) => itemReasonsOf(op).map((r) => [r.code, r.status]);
    const hasLastOwner = OPERATIONS.filter((op) => failuresOf(op).some(([code]) => code === "last_owner")).map((op) => op.name);
    expect(hasLastOwner).toEqual(LAST_OWNER_OPS);
    for (const name of LAST_OWNER_OPS) {
      const failures = failuresOf(operationByName(name) as OperationDef);
      expect(failures).toContainEqual(["last_owner", 409]);
      for (const kept of [
        ["item_invalid", 400],
        ["not_found", 404],
        ["role_insufficient", 403],
        ["version_mismatch", 409],
        ["state_mismatch", 409],
      ])
        expect(failures).toContainEqual(kept);
    }
  });
});

// 形の決まった書く操作の同じ対象の決まり（決まりの考え方は docs/nd-factory/detail/contracts.md の「同じ対象の重なり」）
const SAME_TARGETS: Readonly<Record<string, readonly string[] | "item">> = {
  "approvals.answer": ["approval_id"],
  "delegations.revoke": ["delegation_id"],
  "spend_caps.update": ["team_id"],
  "saas_flags.update": ["name", "level", "user_id"],
  "saas_owners.add": ["user_id"],
  "saas_owners.remove": ["user_id"],
  "local_inputs.create": "item",
  "local_input_images.create": "item",
  "local_inputs.withdraw": ["input_id"],
  "local_inputs.interrupt": "item",
  "machine_teams.update": ["machine_id", "team_id"],
  "machine_concurrency.update": ["machine_id"],
  "machine_runtime.update": ["machine_id"],
  "machine_auto_update.update": ["machine_id"],
  "dev_containers.update": ["machine_id", "docker_container_id"],
  "session_containers.create": "item",
  "machine_registrations.create": "item",
  "machine_registrations.confirm_code": ["machine_id"],
  "session_containers.stop": ["session_id"],
  "session_containers.resume": ["session_id"],
  "session_containers.restart": ["session_id"],
  "session_containers.rename": ["session_id"],
  "session_secrets.give": ["session_id"],
  "session_containers.delete": ["session_id"],
  "session_runs.continue": ["session_id", "issue"],
  "session_runs.dismiss": ["session_id", "issue"],
  "session_queue_items.dismiss": ["session_id", "repo", "name"],
  "session_queue_order.update": ["session_id", "repo"],
  "consultations.create": "item",
  "consultations.push": ["session_id"],
  "consultations.hand": "item",
  "session_editors.open": ["session_id"],
  "session_editors.close": ["editor_id"],
  "session_editors.extend": ["editor_id"],
  "ndf_auths.delete": "item",
  "ndf_auths.update": ["machine_id", "kind", "name"],
  "ndf_auth_logins.create": "item",
  "ndf_auth_logins.code": ["login_id"],
  "ndf_auth_logins.cancel": ["login_id"],
  "ndf_setting_changes.create": ["machine_id", "scope", "key"],
  "ndf_setting_changes.withdraw": ["machine_id", "change_id"],
  "ndf_setting_pulls.create": ["machine_id", "place"],
  "teams.update": ["team_id"],
  "invitations.accept": ["invitation_id"],
  "invitations.delete": ["invitation_id"],
  "logins.delete": ["idp", "subject"],
  "machines.create": "item",
  "machines.delete": ["machine_id"],
  "notices.mark_read": ["notice_id"],
  "notification_targets.create": "item",
  "notification_targets.delete": ["destination_id"],
  "notification_targets.test": ["destination_id"],
  "notification_targets.update": ["destination_id"],
  "organizer_messages.withdraw": ["message_id"],
  "organizers.close": ["organizer_id"],
  "organizers.resume": ["organizer_id"],
  "projects.archive": ["project_id"],
  "projects.update": ["project_id"],
  "shared_document_places.update": ["project_id"],
  "cloud_federations.update": ["project_id"],
  "project_transfers.create": ["project_id"],
  "project_transfers.accept": ["transfer_id"],
  "project_transfers.delete": ["transfer_id"],
  "repositories.remove": ["repo_id"],
  "repositories.update": ["repo_id"],
  "seats.delete": ["team_id", "user_id"],
  "seats.update": ["team_id", "user_id"],
  "seats.leave": ["team_id"],
  "teams.delete": ["team_id"],
  "users.delete": ["version"],
  "delegations.create": "item",
  "sessions.create": "item",
  "sessions.delete": "item",
  "users.update": ["version"],
  "allowed_domains.create": ["domain"],
  "allowed_domains.delete": ["domain"],
  "login_links.create": "item",
  "logins.create": "item",
  "invitations.create": "item",
  "organizer_messages.create": "item",
  "organizers.create": "item",
  "projects.create": "item",
  "github_installations.start": "item",
  "github_installations.verify": "item",
  "github_installations.link": "item",
  "repositories.add": "item",
  "teams.create": "item",
  "work_repositories.create": "item",
  "secrets.create": "item",
  "secrets.update": ["secret_id"],
  "secrets.delete": ["secret_id"],
  "secret_scans.create": ["machine_id"],
  "github_requests.answer": ["request_id"],
  "secret_transfers.create": ["machine_id"],
  "setting_plans.apply": ["plan_id", "index"],
  "setting_plans.revert": ["plan_id"],
};

// アイテムの形の枝（オブジェクトか、オブジェクトの和の選択肢）
function itemBranches(op: OperationDef): z.ZodObject[] {
  if (isPending(op.item)) return [];
  const item: unknown = op.item;
  if (item instanceof z.ZodObject) return [item];
  if (item instanceof z.ZodUnion || item instanceof z.ZodDiscriminatedUnion) return (item.options as unknown[]).filter((o): o is z.ZodObject => o instanceof z.ZodObject);
  return [];
}

describe("同じ対象の決まり", () => {
  it("すべての操作が決まりを持ち、値は項目の名前の並びか \"item\"", () => {
    for (const op of OPERATIONS) {
      const ok = op.sameTarget === "item" || (Array.isArray(op.sameTarget) && op.sameTarget.length > 0);
      expect([op.name, ok]).toEqual([op.name, true]);
    }
  });

  it("形の決まった書く操作は 96 件で、決まりが表と一致する", () => {
    const shapedWrites = OPERATIONS.filter((op) => op.access === "write" && !isPending(op.item));
    expect(shapedWrites).toHaveLength(96);
    const actual = Object.fromEntries(shapedWrites.map((op) => [op.name, op.sameTarget]));
    expect(actual).toEqual(SAME_TARGETS);
  });

  it("読む操作と形の未定の操作は \"item\"", () => {
    for (const op of OPERATIONS.filter((o) => o.access === "read" || isPending(o.item))) expect([op.name, op.sameTarget]).toEqual([op.name, "item"]);
  });

  it("アイテムが version を持つ操作は \"item\" でない", () => {
    const versioned = OPERATIONS.filter((op) => itemBranches(op).some((b) => Object.hasOwn(b.shape, "version")));
    expect(versioned.length).toBeGreaterThan(0);
    for (const op of versioned) expect([op.name, op.sameTarget === "item"]).toEqual([op.name, false]);
  });
});

describe("operationByName・operationByRoute", () => {
  it("名前と経路で同じ定義を引く", () => {
    for (const op of OPERATIONS) {
      expect(operationByName(op.name)).toBe(op);
      expect(operationByRoute(op.route)).toBe(op);
    }
    expect(operationByRoute("/v1/machine/heartbeats/create")?.name).toBe("machine.heartbeats.create");
  });

  it("表に無い名前と経路は undefined", () => {
    expect(operationByName("projects.delete")).toBeUndefined();
    expect(operationByRoute("/v1/sessions")).toBeUndefined();
    expect(operationByRoute("/v1/projects/get/")).toBeUndefined();
  });
});

describe("indexOperations", () => {
  const [first, second] = OPERATIONS;

  it("名前の重なりで投げる", () => {
    expect(() => indexOperations([first, { ...second, name: first.name }])).toThrow(/名前/);
  });

  it("経路の重なりで投げる", () => {
    expect(() => indexOperations([first, { ...second, route: first.route }])).toThrow(/経路/);
  });
});
