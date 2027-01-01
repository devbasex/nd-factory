import { type FirstGuideProgress, firstGuideProgress } from "@nd-factory/core/first-guide";
import { useEffect, useRef, useState } from "react";
import type { OneItem, ScreenIo } from "../../app/operations.ts";
import type { DisplayUnit } from "../../transcript/types.ts";
import { useForegroundPolling } from "../shared/foreground-polling.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import type { ContainerRow, LocalClient } from "./local-session-types.ts";
import { githubOfEntry, GROUPS, type QueueEntry, queueView, type SessionQueue } from "./queue-view.ts";
import { useRememberedText } from "./remembered-flag.ts";

// 最初の 1 件の案内（docs/nd-factory/first-guide.md の「最初の 1 件の案内」）の読み書きと、この会話に出すかの判定。段の判定は packages/core の first-guide.ts が持つ

type Reading = OneItem<"first_guides.get">;
type Guide = NonNullable<Reading["guide"]>;
export type GuideTask = NonNullable<Guide["task"]>;
type Known = Parameters<typeof githubOfEntry>[1];

/** 読み直す間隔。API は、75 秒以内に読まれた会話だけを、既定のブランチを読む対象にする */
const GUIDE_POLL_MS = 30_000;
// 承認の範囲を「あとで決める」で飛ばしたリポジトリ。飛ばしても何も決まらないので、端末だけが覚える
const LATER_KEY = "nd-first-guide-approval-later";

const isSameRepository = (a: string | null, b: string): boolean => a?.toLowerCase() === b.toLowerCase();

/** 任せた 1 件の、キューの行。この会話のキューに無ければ null */
function taskEntry(task: GuideTask | null, queue: SessionQueue | null, halted: boolean, known: Known): QueueEntry | null {
  if (task === null || queue === null) return null;
  const { groups } = queueView(queue, halted);
  const isTask = (entry: QueueEntry): boolean => entry.issue === task.number && (entry.redmine !== null) === (task.tracker !== null) && isSameRepository(githubOfEntry(entry, known), task.repository);
  return GROUPS.flatMap((group) => groups[group]).find(isTask) ?? null;
}

export type FirstGuide = {
  readonly closed: boolean;
  readonly task: GuideTask | null;
  readonly entry: QueueEntry | null;
  readonly container: ContainerRow;
  readonly readsDefaultBranch: boolean;
  readonly progress: FirstGuideProgress;
  /** 済んだ段の数 */
  readonly done: number;
  /** 4 つの段がどれも済んだか */
  readonly finished: boolean;
  /** 開いた形か畳んだ形かを人が選んだ値。選んでいなければ null で、会話に発言があるかで決める */
  readonly opened: boolean | null;
  readonly setOpened: (next: boolean | null) => void;
  readonly approvalLater: boolean;
  readonly setApprovalLater: (next: boolean) => void;
  readonly action: SettingsAction;
  readonly update: (values: { closed: boolean } | { seen: true }) => void;
  readonly reread: () => void;
};

type GuideSource = {
  client: LocalClient;
  io: ScreenIo;
  /** トグル first_guide */
  on: boolean;
  container: ContainerRow | null;
  queue: SessionQueue | null;
  halted: boolean;
  known: Known;
  returnTo: string;
  reloadFeed: () => void;
};

/** この会話に出す案内。案内の行が無い人・ミッションと相談のセッション・任せた 1 件とは別のリポジトリの会話では null */
export function useFirstGuide({ client, io, on, container, queue, halted, known, returnTo, reloadFeed }: GuideSource): FirstGuide | null {
  const [reading, setReading] = useState<Reading | null>(null);
  const [opened, setOpened] = useState<boolean | null>(null);
  const [laterAt, setLaterAt] = useRememberedText(LATER_KEY);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed" });
  const shown = on && container !== null && container.consultation == null ? container : null;
  const guide = reading?.guide ?? null;
  const approvalLater = shown !== null && isSameRepository(laterAt, shown.repository);
  const readsDefaultBranch = reading?.reads_default_branch !== false;
  const progress = firstGuideProgress({ facts: shown?.repository_facts ?? null, readsDefaultBranch, taskFinishedAt: guide?.task?.finished_at ?? null, resultSeenAt: guide?.seen_at ?? null, approvalLater });
  const done = Object.values(progress.states).filter((state) => state === "done").length;
  const finished = done === Object.keys(progress.states).length;
  // 案内の行が無い人と、閉じたか終えた人の会話では、読み直さない
  const isSettled = reading !== null && (guide === null || guide.closed || finished);
  const isReading = shown !== null && !isSettled;
  const now = useRef(() => {});
  useForegroundPolling(
    async (_resumed, signal) => {
      if (shown === null || isSettled) return;
      const reply = await client.call("first_guides.get", [{ viewing: { machine_id: shown.machine_id, session_id: shown.session_id } } as never]);
      signal.throwIfAborted();
      const first = reply.kind === "response" && reply.result.ok ? (reply.result.results[0] as { ok: boolean; item?: Reading } | undefined) : undefined;
      if (first?.ok !== true || first.item === undefined) throw new Error("read");
      setReading(first.item);
    },
    GUIDE_POLL_MS,
    false,
    now,
  );
  // コンテナの一覧は会話より後に届くことがあり、開き直した後も読む
  useEffect(() => {
    if (isReading) now.current();
  }, [isReading]);

  const task = guide?.task ?? null;
  const entry = taskEntry(task, queue, halted, known);
  if (shown === null || guide === null) return null;
  // サブのリポジトリの Issue を任せたときは、それを流しているこの会話に出す
  if (task !== null && entry === null && !isSameRepository(shown.repository, task.repository)) return null;
  const update: FirstGuide["update"] = (values) =>
    action.run("first_guides.update", values, { ids: {} }, "local.guide.saved", (item) => {
      // 結果は案内の形で分かるので、知らせない
      action.setNote(null);
      setReading((last) => (last === null ? null : { ...last, guide: item["guide"] as Guide }));
    });
  return {
    closed: guide.closed,
    task,
    entry,
    container: shown,
    readsDefaultBranch,
    progress,
    done,
    finished,
    opened,
    setOpened,
    approvalLater,
    setApprovalLater: (next) => setLaterAt(next ? shown.repository : null),
    action,
    update,
    reread: () => {
      now.current();
      reloadFeed();
    },
  };
}

/** 閉じる・開き直す・結果を見たことの、送れなかった理由と確かめ。案内を閉じていても出す */
export function FirstGuideNotes({ action, online }: { action: SettingsAction; online: boolean }) {
  return (
    <>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </>
  );
}

const textsOf = (unit: DisplayUnit): readonly string[] => {
  if (unit.kind === "tool_group") return unit.units.flatMap(textsOf);
  if (unit.kind !== "assistant") return [];
  return unit.blocks.flatMap((block) => (block.type === "text" ? [block.text] : block.type === "tool_use" && block.result !== null ? [JSON.stringify(block.result)] : []));
};

/** 承認の範囲を変えるよう頼んだ後に、AI が会話で挙げた最初の Pull Request の番号。頼んでいないか、まだ挙げていなければ null */
export function approvalPull(units: readonly DisplayUnit[], prompts: readonly string[], repository: string): number | null {
  const asked = units.findLastIndex((unit) => unit.kind === "human" && prompts.includes(unit.text.trim()));
  if (asked === -1) return null;
  const head = `https://github.com/${repository}/pull/`.toLowerCase();
  for (const text of units.slice(asked + 1).flatMap(textsOf)) {
    const at = text.toLowerCase().indexOf(head);
    const number = at === -1 ? undefined : /^\d+/.exec(text.slice(at + head.length))?.[0];
    if (number !== undefined) return Number(number);
  }
  return null;
}
