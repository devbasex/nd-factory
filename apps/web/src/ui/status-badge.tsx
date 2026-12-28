import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";

// 色だけに頼らないよう、調子ごとに形の違う印を頭に置く
export const MARKS = {
  waiting: "◆",
  running: "▶",
  done: "✓",
  stopped: "■",
  failed: "✕",
  neutral: "○",
  pending: "◌",
  // 絵文字の形で出さない
  paused: "⏸\uFE0E",
} as const;

export type Tone = keyof typeof MARKS;

/** カタログのテストが調子の数を照合する @internal */
export const TONES = Object.keys(MARKS) as Tone[];

export type StatusBadgeProps = { tone: Tone; labelKey: MessageKey };

/** text は、文言の鍵を持たない言葉（NDF の知らない状態の語など）をそのまま出すときに渡す */
export function StatusBadge({ tone, ...label }: StatusBadgeProps | { tone: Tone; text: string }) {
  const { t } = useI18n();
  return (
    <span className="nd-badge" data-tone={tone}>
      <span aria-hidden="true">{MARKS[tone]}</span>
      <span className="nd-badge-text">{"text" in label ? label.text : t(label.labelKey)}</span>
    </span>
  );
}
