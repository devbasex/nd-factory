import type { MessageKey } from "../../i18n/translate.ts";
import { machineSettingsPath, projectsPath, routePath } from "../../routes/route-table.ts";

// できるようになれば通る操作を断られたときの、理由のコードごとの次の一手（docs/nd-factory/refusal-rules.md の「待たせ方」）

// update は nd ランタイムの更新、connect は PC の接続、link は GitHub の連携、register はリポジトリの登録、visibility は公開範囲の確認、
// wait は待てば空く上限で、開く所は無い
type OpenKind = "update" | "connect" | "link" | "register" | "visibility";
type NextKind = OpenKind | "wait";

const KINDS: Readonly<Record<string, NextKind>> = {
  runtime_outdated: "update",
  images_unsupported: "update",
  machine_offline: "connect",
  machine_stopped: "connect",
  containers_unavailable: "connect",
  github_not_linked: "link",
  repo_not_in_project: "register",
  repository_unregistered: "register",
  repository_not_private: "visibility",
  repo_not_private: "visibility",
  too_many_requests: "wait",
  github_rate_limited: "wait",
  queue_adds_full: "wait",
  organizer_limit: "wait",
};

/** 次の一手の対象。押した操作の値から分かったものだけを持つ */
export type RefusalTarget = { machineId?: string | undefined; projectId?: string | undefined; repository?: string | undefined };

/** register は、登録できる人かで出すものが変わるので、開く所でなくプロジェクトを持つ */
export type RefusalNext =
  | { kind: "register"; projectId: string }
  | { kind: "wait" }
  // href が null なら、開く所を決められない
  | { kind: OpenKind; labelKey: MessageKey; href: string | null; external: boolean };

/** 理由のコードと対象から、次の一手を決める。次の一手を持たない理由なら null */
export function refusalNextOf(reason: string, { machineId, projectId, repository }: RefusalTarget): RefusalNext | null {
  const kind = Object.hasOwn(KINDS, reason) ? KINDS[reason]! : null;
  if (kind === null) return null;
  if (kind === "wait") return { kind };
  if (kind === "register" && projectId !== undefined) return { kind, projectId };
  const labelKey = `write.refused.open.${kind}` as const;
  if (kind === "visibility") return { kind, labelKey, href: repository === undefined ? null : `https://github.com/${repository}/settings`, external: true };
  const hrefs = { update: machineSettingsPath(machineId), connect: machineSettingsPath(machineId), link: `${routePath("R14")}?item=logins`, register: projectsPath() };
  return { kind, labelKey, href: hrefs[kind], external: false };
}

/** 押した操作の値から、次の一手の対象を読む。先に渡したものほど優先する */
export function refusalTargetOf(...sources: readonly unknown[]): RefusalTarget {
  const read = (...names: string[]): string | undefined => {
    for (const source of sources) {
      if (typeof source !== "object" || source === null) continue;
      const found = names.map((name) => (source as Record<string, unknown>)[name]).find((value) => typeof value === "string" && value !== "");
      if (found !== undefined) return found as string;
    }
    return undefined;
  };
  return { machineId: read("machine_id"), projectId: read("project_id"), repository: read("repository", "github_repo") };
}
