import { useEffect, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { useColorScheme } from "../../ui/color-theme.ts";
import type { DiagramRenderer, DiagramResult } from "./diagram-frame.ts";

function Source({ source }: { source: string }) {
  return (
    <div className="nd-scroll" tabIndex={0}>
      <pre>
        <code>{source}</code>
      </pre>
    </div>
  );
}

// mermaid の図。描けなければ、理由とソースを出す。SVG は <img> に入れ、中のスクリプトと外への読み込みを動かさない
export function Diagram({ source, renderer }: { source: string; renderer: DiagramRenderer }) {
  const { t } = useI18n();
  // 選んだ配色テーマの明暗に合わせる（標準なら OS の設定）
  const dark = useColorScheme() === "dark";
  const [result, setResult] = useState<DiagramResult | null>(null);
  useEffect(() => {
    let live = true;
    void renderer.render(source, dark).then((next) => {
      if (live) setResult(next);
    });
    return () => {
      live = false;
    };
  }, [source, dark, renderer]);

  if (result === null) return <p className="nd-note" role="status">{t("screens.documents.diagram.drawing")}</p>;
  if (result.kind === "failed") {
    return (
      <div className="nd-code-block" data-diagram="failed">
        <p className="nd-docs-reason" role="note">
          {t(`screens.documents.diagram.${result.reason}`)}
          {result.detail === undefined ? null : <code className="nd-plain">{result.detail}</code>}
        </p>
        <Source source={source} />
      </div>
    );
  }
  return (
    <figure className="nd-docs-diagram" data-diagram="drawn">
      <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(result.svg)}`} width={result.width} height={result.height} alt={t("screens.documents.diagram.alt")} />
      <details>
        <summary>{t("screens.documents.diagram.source")}</summary>
        <Source source={source} />
      </details>
    </figure>
  );
}
