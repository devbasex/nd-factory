import { type RefObject, useCallback, useEffect, useMemo, useState } from "react";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { reasonKey } from "../i18n/translate.ts";
import type { Project, ProjectDetail, Repository } from "./project-item.ts";
import { useNamePlace } from "./project-name-place.tsx";
import { useRepositoryEdits } from "./project-repositories.tsx";
import type { ProjectItemId } from "./project-rows.tsx";
import type { SecretAsk } from "./secrets.tsx";
import { useOpenItem } from "./settings/settings-frame.tsx";
import { usePendingEntry } from "./shared/decision.tsx";
import { type ReadSpec, type ScreenReadView, useScreenRead } from "./shared/read.ts";
import type { SettingsAction } from "./shared/settings-action.ts";

// プロジェクトの設定（R28）のページの状態。読み出し・変えた結果・項目の行の開閉を分けて持つ（docs/nd-factory/project-settings.md の「項目の行」）

type At = { projectId: string; returnTo: string };

export function useProjectRead(client: RouteClient<"R28">, io: ScreenIo, { projectId, returnTo }: At): ScreenReadView<ProjectDetail> {
  const spec = useMemo(
    (): ReadSpec<"R28", ProjectDetail> => ({
      reads: [
        { op: "projects.get", item: { project_id: projectId } },
        { op: "repositories.list", item: { project_id: projectId }, pages: "all" },
      ],
      projectId,
      offline: "unreadable",
      returnTo,
      select: (parts) => ({
        project: (parts["projects.get"] ?? null) as Project | null,
        // ダミーは行を絞らないので、このプロジェクトの行だけを出す
        repositories: ((parts["repositories.list"] ?? []) as Repository[]).filter((r) => r.project_id === projectId),
      }),
    }),
    [projectId, returnTo],
  );
  return useScreenRead(spec, client, io);
}

/** 項目を変える操作と、その結果と、確定待ちの件。action は、確認のダイアログ（AskDialog）を置く部品が作って渡す */
export function useProjectChanges(client: RouteClient<"R28">, io: ScreenIo, at: At & { read: ScreenReadView<ProjectDetail>; action: SettingsAction }) {
  const { projectId, action } = at;
  const { reload } = at.read;
  const { setNote } = action;
  const edits = useNamePlace(client, io, at);
  const repositoryEdits = useRepositoryEdits(client, io, at);
  const clearSaved = () => {
    edits.save.clear();
    repositoryEdits.save.clear();
  };
  // 最後に変えた項目。結果をその行のすぐ下に出す
  const [changed, setChanged] = useState<ProjectItemId>("assignment");
  const actionAt = (item: ProjectItemId): SettingsAction => ({
    ...action,
    run: (...args) => {
      setChanged(item);
      clearSaved();
      action.run(...args);
    },
    setNote: (note) => {
      setChanged(item);
      clearSaved();
      setNote(note);
    },
  });
  // 確定待ちの件が後の送信で拒まれた理由は、確定待ちを出していた項目「所属チーム」に出す
  const onRejected = useCallback(
    (reason: string) => {
      setChanged("assignment");
      setNote({ key: reasonKey(reason), alert: true });
    },
    [setNote],
  );
  const pending = usePendingEntry(io.device, projectId, reload, onRejected);
  const withdrawalPending = usePendingEntry(io.device, edits.project?.transfer?.transfer_id ?? "", reload, onRejected);
  const clear = () => {
    setNote(null);
    clearSaved();
  };
  return { action, actionAt, changed, edits, repositoryEdits, pending, withdrawalPending, clear };
}
export type ProjectChanges = ReturnType<typeof useProjectChanges>;

// 行のボタンが、項目を開かずに行のすぐ下に出す欄
export type Choice = "repositories" | "shared-documents";
// 次に描いたらフォーカスを移す所。opened は、その項目が開くのを待つとき。無ければ、押した所が消えてフォーカスを失ったときだけ移す
type Goal = { at: string; opened?: ProjectItemId };

/** 開いている項目と、行のすぐ下の欄と、フォーカスを移す所 */
export function useProjectRows(heading: RefObject<HTMLElement | null>, { edits, clear }: Pick<ProjectChanges, "edits" | "clear">) {
  const { open, show } = useOpenItem(true);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [asked, setAsked] = useState<SecretAsk | null>(null);
  const [goal, setGoal] = useState<Goal | null>(null);
  // 開く項目が替わったら、行の下の欄と、前の項目の結果を消す
  useEffect(() => {
    setChoice(null);
    // 頼んだ欄は、閉じるか、登録を送るか、ほかの項目へ移るまで覚える。ページが保留になって一覧の部品を作り直しても、開き直せるようにするため
    if (open !== "secrets") setAsked(null);
    clear();
  }, [open]);
  useEffect(() => {
    if (goal === null || (goal.opened !== undefined && goal.opened !== open)) return;
    setGoal(null);
    if (goal.opened === undefined && document.activeElement !== null && document.activeElement !== document.body) return;
    heading.current?.closest("[data-settings]")?.querySelector<HTMLElement>(goal.at)?.focus();
  }, [goal, open, heading]);

  // 欄を閉じると押した所が消えるので、行のボタンへ移す
  const focusQuick = (item: ProjectItemId) => setGoal({ at: `[data-item="${item}"] [data-part="quick"] button` });
  return {
    open,
    choice,
    asked,
    focusQuick,
    openItem: (item: ProjectItemId) => {
      show(item);
      setGoal({ at: `[data-item="${item}"] .nd-settings-head`, opened: item });
    },
    editName: (text: string) => {
      show("name");
      edits.editName(text);
      setGoal({ at: '[data-item="name"] .nd-settings-body input', opened: "name" });
    },
    // 登録の欄か、値の無いシークレットの値の欄を開く。フォーカスは、欄を開いたシークレットの一覧が移す
    askSecret: (secretId: string | null) => {
      setAsked({ secretId });
      show("secrets");
    },
    secretAskEnded: () => setAsked(null),
    toggleChoice: (next: Choice) => setChoice(choice === next ? null : next),
    /** 行のすぐ下の欄で保存した */
    choiceSaved: (item: Choice) => {
      setChoice(null);
      focusQuick(item);
    },
  };
}
export type ProjectRows = ReturnType<typeof useProjectRows>;
