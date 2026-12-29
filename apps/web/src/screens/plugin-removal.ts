import { useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { pageOf } from "./local/session-chain.ts";
import { useWriter } from "./shared/use-writer.ts";
import type { SubmitContext, WriteOutcome } from "./shared/write.ts";

// プラグインの削除と「元に戻す」（docs/nd-factory/plugins.md の「「プラグイン」のページ」）。
// 削除した行は残らないので、同じリポジトリ・パス・SHA で足し直し、有効・無効と使うプロジェクトを削除の前にそろえる

type Plugin = ListRow<"plugins.list">;

// 1 回の plugins.update で入れるか外せるプロジェクトの数
const PROJECTS_AT_ONCE = 100;

export type Notice = { key: MessageKey; name: string; alert: boolean; undo: (() => void) | null };

/** 使うプロジェクトを持つ行（プラグインとコネクタ） */
export type Used = { readonly enabled: boolean; readonly project_ids: readonly string[]; readonly future_projects: boolean | null };

type Change = { enabled?: boolean; future_projects?: boolean; add_project_ids?: string[]; remove_project_ids?: string[] };

/** now を was と同じ有効・無効と使うプロジェクトにする変更。1 回で送れる数ずつに分け、同じなら空 */
export function changesTo(was: Used, now: Used): Change[] {
  const [before, after] = [new Set<string>(was.project_ids), new Set<string>(now.project_ids)];
  const add = [...before].filter((id) => !after.has(id));
  const remove = [...after].filter((id) => !before.has(id));
  const first: Change = {
    ...(was.enabled === now.enabled ? {} : { enabled: was.enabled }),
    ...(was.future_projects === null || was.future_projects === now.future_projects ? {} : { future_projects: was.future_projects }),
  };
  const changes: Change[] = [];
  for (let at = 0; at === 0 || at < Math.max(add.length, remove.length); at += PROJECTS_AT_ONCE) {
    const [adding, removing] = [add.slice(at, at + PROJECTS_AT_ONCE), remove.slice(at, at + PROJECTS_AT_ONCE)];
    changes.push({ ...(at === 0 ? first : {}), ...(adding.length === 0 ? {} : { add_project_ids: adding }), ...(removing.length === 0 ? {} : { remove_project_ids: removing }) });
  }
  return changes.filter((change) => Object.keys(change).length > 0);
}

export type PluginRemoval = { remove(plugin: Plugin): Promise<void>; busy: boolean; notice: Notice | null; clear(): void };

export function usePluginRemoval(client: RouteClient<"R14">, io: ScreenIo): PluginRemoval {
  const writer = useWriter(client, io, { returnTo: "/me" });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const send = async (op: "plugins.create" | "plugins.update" | "plugins.delete", values: unknown, ctx: SubmitContext): Promise<WriteOutcome> => {
    const outcome = await writer.submit(op, values as never, ctx);
    // 前に送って結果の分からない件が残っていても、送った後に一覧で確かめるので、続けて送ってよい
    return outcome.kind === "resume" ? writer.startAnew({ op, values, ctx }) : outcome;
  };
  // 今の一覧。入れられる数の上限は 1 ページに収まる。読めなければ null
  const list = async (): Promise<readonly Plugin[] | null> => {
    const reply = await client.call("plugins.list", [{}]);
    const page = pageOf<Plugin>(reply);
    return page.kind === "ok" ? page.items : null;
  };

  // 結果が分からないときも一覧で確かめる。足し直しは済んでいてそろえる所だけが残ったときも、もう一度押せば続きから進む
  const restore = async (was: Plugin): Promise<"done" | "partly" | "failed"> => {
    const { repository, path, commit_sha } = was;
    await send("plugins.create", { repository, path, commit_sha }, { ids: {} });
    const now = (await list())?.find((p) => p.repository === repository && p.path === path && p.commit_sha === commit_sha);
    if (now === undefined) return "failed";
    let { version } = now;
    for (const change of changesTo(was, now)) {
      const outcome = await send("plugins.update", change, { ids: { plugin_id: now.plugin_id }, check: { version } });
      if (outcome.kind !== "confirmed") return "partly";
      version += 1;
    }
    return "done";
  };
  const isRemoved = async (plugin: Plugin): Promise<boolean> => {
    const outcome = await send("plugins.delete", undefined, { ids: { plugin_id: plugin.plugin_id } });
    if (outcome.kind === "confirmed") return true;
    const left = await list();
    return left !== null && !left.some(({ plugin_id }) => plugin_id === plugin.plugin_id);
  };

  const undo = async (plugin: Plugin): Promise<void> => {
    setBusy(true);
    const result = await restore(plugin).catch(() => "failed" as const);
    setBusy(false);
    setNotice({
      key: result === "done" ? "screens.plugins.undone" : result === "partly" ? "screens.plugins.restorePartly" : "screens.plugins.restoreFailed",
      name: plugin.name,
      alert: result !== "done",
      undo: result === "done" ? null : () => void undo(plugin),
    });
  };
  const remove = async (plugin: Plugin): Promise<void> => {
    setNotice(null);
    setBusy(true);
    const removed = await isRemoved(plugin).catch(() => false);
    setBusy(false);
    setNotice({ key: removed ? "screens.plugins.removed" : "screens.plugins.removeFailed", name: plugin.name, alert: !removed, undo: removed ? () => void undo(plugin) : null });
  };
  return { remove, busy, notice, clear: () => setNotice(null) };
}
