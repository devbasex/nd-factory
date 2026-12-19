import { useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { TextField } from "../../ui/text-field.tsx";

// テーマの画面の「説明の資料にする」（docs/nd-factory/detail/work-repository.md の「説明の資料にする」）。
// 読む人を選ぶと、相談の会話へ資料の案を頼む文を送るだけである。案は AI が相談の作業場所に書き、人が書く前の差分を読んで「文書に書く」を押すまで文書に入らない。
// nd-factory は資料を人に送らない。人が文書ビューアでコピーするか、GitHub から取る

/** 読む人の候補の鍵。候補に無い人も書ける */
const READERS = ["boss", "team", "customer", "executive"] as const;

/** 読む人の欄の長さの上限 */
const READER_MAX = 100;

/** 説明の資料にする欄。ask は相談の会話へ文を送る。会話がまだ開いていなければ null */
export function BriefPanel({ ask, busy }: { ask: ((text: string) => void) | null; busy: boolean }) {
  const { t } = useI18n();
  const [reader, setReader] = useState("");
  const who = reader.trim();
  return (
    <section className="nd-consult-diff" data-part="brief" aria-label={t("screens.work.brief.title")}>
      <h3>{t("screens.work.brief.title")}</h3>
      <p className="nd-note">{t("screens.work.brief.lead")}</p>
      <TextField label={t("screens.work.brief.reader")} value={reader} maxLength={READER_MAX} suggestions={READERS.map((key) => t(`screens.work.brief.readers.${key}`))} onChange={setReader} />
      <p>
        <Button disabled={ask === null || who === "" || busy} onClick={() => ask?.(t("screens.work.brief.ask", { reader: who }))}>
          {t("screens.work.brief.draft")}
        </Button>
      </p>
      <p className="nd-note" data-part="brief-handing">
        {t("screens.work.brief.handing")}
      </p>
    </section>
  );
}
