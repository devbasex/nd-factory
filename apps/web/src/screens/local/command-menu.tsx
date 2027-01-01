import type { SessionCommands } from "@nd-factory/contracts/session-commands";
import { type KeyboardEvent, type ReactNode, useId, useMemo, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { ComboboxOption } from "../../ui/combobox-option.tsx";
import { RemainingNote } from "../shared/truncated-note.tsx";
import { type CommandCandidate, candidatesOf, commandQueryOf, commandTextOf, matchCommands } from "./command-candidates.ts";

// 会話の入力欄の命令の候補の一覧（docs/nd-factory/detail/local-conversation.md の「命令の候補」）。
// 欄の先頭で `/` を打つと、その会話で使える命令を欄の上に出す。開いている間の ↑・↓・Enter・Tab・Esc は一覧が受け、閉じているときは欄の今の動きのまま

export type CommandMenu = {
  /** 一覧が開いているか */
  readonly open: boolean;
  /** 欄のキーを一覧が受けたら真。受けたキーは、欄の動き（送る・履歴・応答の停止）に回さない */
  onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean;
  /** 欄に付ける、一覧とのつながり（読み上げに選んでいる行を伝える） */
  readonly fieldProps: { "aria-autocomplete": "list"; "aria-controls"?: string; "aria-activedescendant"?: string };
  /** 打った文が、この会話の命令でない `/` の文か。端末の命令としては動かないことを知らせる */
  readonly unknown: boolean;
  /** 欄の上に出す一覧。閉じていれば null */
  readonly list: ReactNode;
};

/** `commands` が null（一覧を受け取れない版の nd ランタイムの会話など）なら、何も出さない。`skillsRemaining` は、一覧に入らなかった Skill の残りの数。`choose` は選んだ命令を欄に入れる */
export function useCommandMenu(text: string, commands: SessionCommands | null, skillsRemaining: number | undefined, choose: (text: string) => void): CommandMenu {
  const { t } = useI18n();
  const id = useId();
  // Esc で閉じたときの文。同じ文の間は開き直さない
  const [dismissed, setDismissed] = useState<string | null>(null);
  // 選んでいる候補の名前。絞り込みが変わっても、残っていれば同じ行を選んだままにする
  const [picked, setPicked] = useState<string | null>(null);
  const candidates = useMemo(() => candidatesOf(commands), [commands]);
  const query = commandQueryOf(text);
  const items = useMemo(() => (query === null ? [] : matchCommands(candidates, query)), [candidates, query]);
  const open = items.length > 0 && dismissed !== text;
  const at = Math.max(0, items.findIndex((item) => item.name === picked));
  const current = open ? items[at] : undefined;
  const optionId = (index: number): string => `${id}-${index}`;
  const pick = (candidate: CommandCandidate): void => {
    setPicked(null);
    choose(commandTextOf(candidate));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open || current === undefined || event.altKey || event.ctrlKey || event.metaKey) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // 端で止まる（Claude Code と同じ）
      const next = Math.min(items.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)));
      setPicked(items[next]?.name ?? null);
    } else if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) {
      pick(current);
    } else if (event.key === "Escape") {
      setDismissed(text);
    } else return false;
    event.preventDefault();
    return true;
  };
  const name = commandQueryOf(`${text.split(/\s/, 1)[0] ?? ""}`);
  const unknown = commands !== null && !open && name !== null && name !== "" && !candidates.some((candidate) => candidate.name === name);
  const list = open ? (
    <div className="nd-command-menu" data-part="command-menu">
      <div id={`${id}-list`} role="listbox" aria-label={t("local.message.commands.label")}>
        {items.map((item, index) => (
          <ComboboxOption key={item.name} id={optionId(index)} selected={item === current} onPick={() => pick(item)} onHover={() => setPicked(item.name)} data-command={item.name}>
            <span className="nd-command-name">
              /{item.name}
              {item.kind === "builtin" && item.name === "compact" ? <span className="nd-note"> {t("local.message.commands.compactHint")}</span> : null}
            </span>
            <span className="nd-note">{item.kind === "builtin" ? t(`local.message.commands.${item.name}`) : item.description}</span>
          </ComboboxOption>
        ))}
      </div>
      <RemainingNote remaining={skillsRemaining} all={t("local.message.commands.rest")} />
    </div>
  ) : null;
  const fieldProps = { "aria-autocomplete": "list" as const, ...(open ? { "aria-controls": `${id}-list` } : {}), ...(current === undefined ? {} : { "aria-activedescendant": optionId(at) }) };
  return { open, onKeyDown, fieldProps, unknown, list };
}
