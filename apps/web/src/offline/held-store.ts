import { type AuthzRecord, judgeVisibility, type Target } from "./authz.ts";
import { unseal } from "./crypto.ts";
import { type DeviceDb, type HeldRow, type HoldReason, type KeyRow, readOwner } from "./db.ts";
import { commitGuarded, type Owner, prepareGuard } from "./guarded-commit.ts";
import type { OutboxBody } from "./outbox.ts";

// 保留の件の読み出しと、確認の後の破棄。利用者が破棄を確認するまで残す

export type HeldItem = {
  answerTag: string;
  holdReason: HoldReason;
  kind: HeldRow["kind"];
  // 復号できなければ null
  body: OutboxBody | null;
};

export type HeldView = {
  answerTag: string;
  holdReason: HoldReason;
  operation?: string;
  pressedAt?: number;
  unreadableKind?: HeldRow["kind"];
  // 対象を今の権限で見られると確かめられなければ null
  content: Pick<OutboxBody, "input" | "targetId" | "projectId" | "check" | "transfer" | "result" | "checked"> | null;
};

export type HeldStore = {
  list(): Promise<HeldItem[]>;
  // このタブの利用者とセッションが端末の持ち主とログインの行に合うときだけ消す。合わなければ stale
  discard(answerTag: string): Promise<"deleted" | "kept" | "stale">;
};

export function createHeldStore({ db, owner }: { db: DeviceDb; owner: Owner }): HeldStore {
  return {
    async list() {
      const owner = await readOwner(db);
      const rows = await db.getAll("held");
      return Promise.all(
        rows.map(async ({ answerTag, holdReason, kind, iv, data }) => ({
          answerTag,
          holdReason,
          kind,
          body: owner === null ? null : await unseal<OutboxBody>(owner.key, { iv, data }).catch(() => null),
        })),
      );
    },
    async discard(answerTag) {
      // ログインの行は token の取り直しでも書き換わるので、照合からやり直す
      for (let attempt = 0; attempt < 3; attempt += 1) {
        // 破棄は記録を使わない。記録を復号できない端末でも、持ち主とセッションの照合だけで消せるようにする
        const guard = await prepareGuard(db, owner, { readAuthz: false });
        if (guard === null) return "stale";
        let found = false;
        const result = await commitGuarded(guard, async (tx) => {
          found = (await tx.objectStore("held").get(answerTag)) !== undefined;
          if (found) await tx.objectStore("held").delete(answerTag);
          return true;
        });
        if (result === "committed") return found ? "deleted" : "kept";
      }
      return "stale";
    },
  };
}

// アカウントの設定の操作は、常に見られる
const OWN_SETTINGS = new Set(["users.update", "notices.mark_read"]);

function targetOf(body: OutboxBody): Target | null {
  // 受け入れるプロジェクトはまだ割り当てられていないので、受け入れ先のチームで確かめる
  if (body.transfer !== undefined) return { team: body.transfer.teamId };
  return body.projectId === null ? null : { project: body.projectId };
}

// 見られる対象の記録。無いか復号できなければ null で、照合は見られないとして扱う
export async function readHeldAuthz(db: DeviceDb, keys: KeyRow): Promise<AuthzRecord | null> {
  const row = await db.get("authz", "authz");
  return row === undefined ? null : await unseal<AuthzRecord>(keys.key, row).catch(() => null);
}

// 記録が無いか確かめられなければ、見られないとして扱う（割り当ての外のプロジェクトの中身を出さない）
export function readable(body: OutboxBody, record: AuthzRecord | null): boolean {
  const target = targetOf(body);
  if (target === null) return OWN_SETTINGS.has(body.operation);
  if (record === null || (record.allowedTeamIds === undefined && "team" in target)) return false;
  return judgeVisibility(record, target, 0) === "show";
}

export function visibleFieldsOf(item: HeldItem, record: AuthzRecord | null): HeldView {
  const { answerTag, holdReason, body } = item;
  if (body === null) return { answerTag, holdReason, unreadableKind: item.kind, content: null };
  const { operation, pressedAt, input, targetId, projectId, check, transfer, result, checked } = body;
  const content = readable(body, record) ? { input, targetId, projectId, check, transfer, result, ...(checked === undefined ? {} : { checked }) } : null;
  return { answerTag, holdReason, operation, pressedAt, content };
}
