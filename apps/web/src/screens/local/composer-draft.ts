import { type RefObject, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useDraft } from "../../ui/draft.ts";
import { checkFields } from "../shared/form.ts";
import { type AttachedElement, messageWith } from "./attached-elements.ts";
import { caretLine } from "./caret-line.ts";
import { type KeptDrafts, NO_KEPT_DRAFTS } from "./kept-draft.ts";
import { draftOf, moveRecall, type Recall, startRecall } from "./message-history.ts";

// 会話の入力欄（message-composer.tsx）の文。書きかけの置き場・外から入れる下書き・履歴の呼び戻しと、送れない文の案内を持つ

/** 書きかけの文を消さずに、その後ろへ足す。足す文が空なら変えない */
const appendTo = (draft: string, text: string): string => (text === "" ? draft : draft.trim() === "" ? text : `${draft}\n${text}`);

// 外から入れる下書き。変わるたびに欄へ入れて、欄へ移る。送らない。
// append は質問のカード（#624）と承認資料の「質問する」（#623）で、書きかけの後ろへ足す。replace は開始のページ（#627）で、欄の文と入れ替える
export type ComposerPreset = { text: string; count: number; mode: "append" | "replace" };

/** 書きかけの置き場での、入力欄の名前 */
const MESSAGE_DRAFT = "message";

export type DraftOptions = {
  box: RefObject<HTMLTextAreaElement | null>;
  kept?: KeptDrafts;
  history(): readonly string[];
  preset?: ComposerPreset | null;
  covered?: boolean;
  busy: boolean;
};

export type ComposerDraft = {
  text: string;
  setText(text: string): void;
  /** 書きかけの文を消さず、その後ろへ足す */
  append(text: string): void;
  /** 文を入れ替え、履歴をたどるのを終える */
  replace(text: string): void;
  /** 送った後の欄にする。履歴の文を送ったときは、たどる前の書きかけの文を戻し、ほかは空にする */
  settle(): void;
  /** 履歴を動かしたら true。カーソルは、続けて押すとさらに進む所に置く */
  recallBy(field: HTMLTextAreaElement, by: -1 | 1): boolean;
};

export function useComposerDraft({ box, kept = NO_KEPT_DRAFTS, history, preset = null, covered = false, busy }: DraftOptions): ComposerDraft {
  const [text, setText] = useState(() => {
    const draft = kept.read(MESSAGE_DRAFT);
    return typeof draft === "string" ? draft : "";
  });
  // 履歴をたどっている間だけ持つ
  const [recall, setRecall] = useState<Recall | null>(null);
  useDraft(text === "" ? draftOf(recall) : text);
  // 履歴をたどっている間は、たどる前の書きかけの文を残す。送ると空（か、たどる前の文）になり、残した文も入れ替わる
  const writing = recall === null ? text : draftOf(recall);
  useEffect(() => {
    kept.write(MESSAGE_DRAFT, writing === "" ? null : writing);
  }, [kept, writing]);
  const focused = useRef<ComposerPreset | null>(null);
  // append では書きかけの文を消さずに、その後ろへ足す
  useEffect(() => {
    if (preset !== null) setText((last) => (preset.mode === "replace" ? preset.text : appendTo(last, preset.text)));
  }, [preset]);
  useEffect(() => {
    if (preset === null || covered || focused.current === preset) return;
    focused.current = preset;
    box.current?.focus({ preventScroll: true });
  }, [box, preset, covered]);
  const replace = (next: string) => {
    setText(next);
    setRecall(null);
  };
  const recallBy = (field: HTMLTextAreaElement, by: -1 | 1): boolean => {
    if (busy || field.selectionStart !== field.selectionEnd || (by === 1 && recall === null)) return false;
    const line = caretLine(field);
    if (!(by === -1 ? line.first : line.last)) return false;
    const next = moveRecall(recall ?? startRecall(history(), text), text, by);
    if (next === null) return false;
    flushSync(() => {
      setText(next.texts[next.at] ?? "");
      // 書きかけの文へ戻ったら、たどるのを終える
      setRecall(next.at === next.texts.length - 1 ? null : next);
    });
    field.setSelectionRange(field.value.length, field.value.length);
    if (by === -1 && !caretLine(field).first) field.setSelectionRange(0, 0);
    return true;
  };
  return { text, setText, append: (added) => setText((last) => appendTo(last, added)), replace, settle: () => replace(draftOf(recall)), recallBy };
}

/** 空の案内を出しておく時間（ミリ秒） */
const REQUIRED_SHOWN_MS = 4_000;

export type ComposerProblem = "local.message.required" | "local.message.tooLong" | "local.message.element.tooLong";

// 空でない 1 つの文が外れるのは、長さの上限だけ。要素は、どう直すかの文が無いと AI に伝わらないので、画像と違って文を求める
function problemOf(text: string, images: number, elements: readonly AttachedElement[]): ComposerProblem | null {
  if (text.trim() === "") return images > 0 && elements.length === 0 ? null : "local.message.required";
  if (checkFields("local_inputs.create", { question_id: null, answers: [messageWith(text, elements)] }).ok) return null;
  return elements.length === 0 ? "local.message.tooLong" : "local.message.element.tooLong";
}

/** 送れない文の案内。check は送る前に確かめて案内を出し、送れれば真を返す */
export function useComposerProblem(text: string, images: readonly File[], elements: readonly AttachedElement[]): { error: ComposerProblem | null; check(): boolean } {
  const [error, setError] = useState<ComposerProblem | null>(null);
  useEffect(() => {
    if (error !== "local.message.required") return;
    const timer = setTimeout(() => setError(null), REQUIRED_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [error]);
  // 文が変わったら案内を消す。「長すぎる」は、上限に収まるまで残す
  useEffect(() => {
    setError((last) => {
      if (last === null || last === "local.message.required") return null;
      const left = problemOf(text, 0, elements);
      return left === "local.message.required" ? null : left;
    });
  }, [text, images, elements]);
  const check = () => {
    const invalid = problemOf(text, images.length, elements);
    setError(invalid);
    return invalid === null;
  };
  return { error, check };
}
