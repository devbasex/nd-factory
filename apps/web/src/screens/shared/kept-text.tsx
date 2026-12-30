import { useI18n } from "../../i18n/context.ts";
import { CopyButton } from "../../ui/copy-button.tsx";
import { useDetailMark } from "./detail-marks.ts";

type KeptTextProps = {
  detailKey: string;
  /** 印のほかに、出さない文を決める。まだ答えられる問いの文と、届いた回答と同じ文 */
  hides?: (answerId: string, text: string) => boolean;
};

/** 回答が済んで入力欄が消えた詳細に、この端末から送らなかった書きかけの文を、読んで写せる形で出す。無ければ何も出さない */
export function KeptText({ detailKey, hides = () => false }: KeptTextProps) {
  const { t } = useI18n();
  const { answers } = useDetailMark(detailKey);
  const texts = [...answers].flatMap(([answerId, { texts, answeredHere }]) => (answeredHere ? [] : texts.filter((text) => !hides(answerId, text))));
  if (texts.length === 0) return null;
  return (
    <section data-part="kept-text">
      <p className="nd-note">{t("screens.decision.keptText")}</p>
      {texts.map((text, i) => (
        <div key={i}>
          <p className="nd-plain">{text}</p>
          <CopyButton text={text} labelKey="copy.keptText" />
        </div>
      ))}
    </section>
  );
}
