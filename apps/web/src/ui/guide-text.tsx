import { useId, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import { TERM_IDS, type TermId } from "../i18n/translate.ts";

// 専門の語に説明を添える部品（docs/nd-factory/beginner-mode.md の「変わるもの」）。語・並べて書く言い方・説明は翻訳のファイルの terms が持つ

type Part = string | { id: TermId; paired: string };

/** 文を、並べて書いた語の所で分ける */
function partsOf(text: string, terms: readonly { id: TermId; paired: string }[]): Part[] {
  const first = terms
    .map((term) => ({ term, at: text.indexOf(term.paired) }))
    .filter(({ at }) => at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (first === undefined) return [text];
  const { term, at } = first;
  return [text.slice(0, at), term, ...partsOf(text.slice(at + term.paired.length), terms)];
}

/** 引いた文を出す。ビギナーモードでは、並べて書いた語を押すと説明が開く。通常モードでは文だけを出す */
export function GuideText({ text }: { text: string }) {
  const { t, guideMode } = useI18n();
  if (guideMode !== "beginner") return text;
  const terms = TERM_IDS.map((id) => ({ id, paired: t(`terms.${id}.paired`) }));
  return partsOf(text, terms).map((part, index) => (typeof part === "string" ? part : <Term key={index} {...part} />));
}

function Term({ id, paired }: { id: TermId; paired: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const note = useId();
  return (
    <>
      <button type="button" className="nd-term" data-term={id} aria-expanded={open} aria-controls={open ? note : undefined} onClick={() => setOpen(!open)}>
        {paired}
      </button>
      {open ? (
        <span id={note} role="note" className="nd-term-note">
          <b>{t(`terms.${id}.name`)}</b>: {t(`terms.${id}.meaning`)}
        </span>
      ) : null}
    </>
  );
}
