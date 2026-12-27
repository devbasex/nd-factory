import { createContext, useContext, useEffect, useMemo } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { machineSettingsPath, routePath } from "../../routes/route-table.ts";
import { messageId, type MessageLine, type MessageStyle, type SystemMessage, SystemMessagesContext } from "../../ui/system-messages.ts";
import { type MachineNotice, machineNotices } from "../local/machine-notices.ts";
import { RestBack } from "./machine-stop.tsx";
import { UPDATE_GROUP_SCOPE, updateGroups, updateMessage } from "./runtime-update.tsx";

// 会話を開いた PC の知らせを、システムメッセージとして出す（docs/nd-factory/detail/local-conversation.md の「読むページの決まり」）。
// 会話のページは、どの PC を見ているかだけを伝え、値は枠の一覧（machines.list）から読む。ページを移っても、出したままにするためである

type Machine = ListRow<"machines.list">;

/**
 * 会話を開いた PC と、オフラインになればその会話の入力欄の上の 1 行が言うか（言うなら、トーストにしない）。
 * 一時停止は、その 1 行が言うことが無いので持たない
 */
export type WatchedMachines = ReadonlyMap<string, boolean>;

/** 会話を開いた PC を伝える口。枠の無い所では何もしない */
export const WatchMachineContext = createContext<(machineId: string, saysOffline: boolean) => void>(() => {});

/** 前と同じなら同じ値を返し、枠を描き直さない */
export const withWatched = (before: WatchedMachines, machineId: string, saysOffline: boolean): WatchedMachines =>
  before.get(machineId) === saysOffline ? before : new Map(before).set(machineId, saysOffline);

/** 会話のページに置く。描くものは無い */
export function WatchMachine({ machineId, saysOffline }: { machineId: string; saysOffline: boolean }) {
  const watch = useContext(WatchMachineContext);
  useEffect(() => watch(machineId, saysOffline), [watch, machineId, saysOffline]);
  return null;
}

// 知らせの種類ごとの出し方。種類を足すと、ここに足すまで型検査が落ちる。版の食い違い（outdated）は、更新のトーストが 1 つにまとめて出す
const NOTICE_STYLES: Readonly<Record<Exclude<MachineNotice["kind"], "outdated">, MessageStyle>> = {
  rest: "action",
  unverified: "action",
  offline: "action",
  paused: "action",
  quota: "action",
  collector: "action",
  storage: "action",
  node: "action",
};

const lineOf = ({ key, values }: MachineNotice): MessageLine => ({ key, ...(values === undefined ? {} : { values }) });

type Props = {
  machines: readonly Machine[];
  /** machines が今の値か。端末の写しと、読み直せていない間の値では、出しも消しもしない */
  current: boolean;
  watched: WatchedMachines;
  client: RouteClient<"R19">;
  io: ScreenIo;
  reload: () => void;
};

/** 描くものは無い。見ている PC の今の知らせを、システムメッセージの口へ渡す */
export function MachineMessages({ machines, current, watched, client, io, reload }: Props) {
  const i18n = useI18n();
  const store = useContext(SystemMessagesContext);
  const messages = useMemo(() => {
    const { t, locale, timeZone } = i18n;
    const groups = updateGroups(machines, (id) => watched.has(id), i18n);
    const own = machines.flatMap((machine): SystemMessage[] => {
      const saysOffline = watched.get(machine.machine_id);
      if (saysOffline === undefined) return [];
      const base = { scope: machine.machine_id, title: machine.name };
      const link = (key: "local.notices.updateSteps" | "systemMessages.openEnvironment") => <Link to={machineSettingsPath(machine.machine_id)}>{t(key)}</Link>;
      const textOf = ({ key, values }: MachineNotice) => t(key, { ...values, ...(values?.at === undefined ? {} : { at: formatDateTime(values.at, { locale, timeZone }) }) });
      const notices = machineNotices(machine);
      const outdated = notices.find(({ kind }) => kind === "outdated");
      const update = updateMessage({ machine, client, io, returnTo: routePath("R19"), reload, steps: link("local.notices.updateSteps") }, i18n, outdated === undefined ? null : lineOf(outdated));
      const others = notices.flatMap((notice): SystemMessage[] => {
        const { kind, key, steps, values } = notice;
        if (kind === "outdated") return [];
        return [
          {
            ...base,
            kind,
            // 受信が途絶えた時刻・休ませた時刻が違えば、別の出来事である
            mark: kind === "offline" || kind === "rest" ? `${key}:${values?.at ?? ""}` : key,
            style: NOTICE_STYLES[kind],
            text: textOf(notice),
            record: { lines: [lineOf(notice)], targets: [{ machine_id: machine.machine_id }] },
            detail: (
              <>
                {kind === "rest" ? <RestBack machine={machine} client={client} io={io} returnTo={routePath("R19")} reload={reload} /> : null}
                {link(steps === true ? "local.notices.updateSteps" : "systemMessages.openEnvironment")}
              </>
            ),
            quiet: kind === "offline" && saysOffline,
          },
        ];
      });
      if (update === null) return others;
      // まとめに並ぶ間は quiet にし、PC ごとに見せ終えたことを忘れない
      const group = groups.find(({ machineIds }) => machineIds.has(machine.machine_id))?.message;
      return [{ ...base, ...update, ...(group === undefined ? {} : { group: messageId(group), quiet: group.quiet !== true }) }, ...others];
    });
    return [...groups.map(({ message }) => message), ...own];
  }, [machines, watched, client, io, reload, i18n]);
  useEffect(() => {
    if (current) store.sync([...watched.keys(), UPDATE_GROUP_SCOPE], messages);
  }, [current, store, watched, messages]);
  return null;
}
