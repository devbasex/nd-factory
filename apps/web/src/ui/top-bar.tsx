import { createContext, useContext } from "react";

// ページの上の帯。題と説明を出す。主操作を出すページは無いので、主操作の置き場は持たない
export type TopBarProps = { title: string; description?: string };

/**
 * 帯の題がページの題（h1）か。パネルの配置で、URL が指していないパネル（文書のパネル）は偽にし、題を h2 にする。
 * ページの題を、URL が指すものの 1 つだけにするためである（見た目は変えない）
 */
export const PageTitleContext = createContext(true);

export function TopBar({ title, description }: TopBarProps) {
  const Title = useContext(PageTitleContext) ? "h1" : "h2";
  return (
    <header className="nd-top">
      <div>
        <Title>{title}</Title>
        {description === undefined ? null : <p className="nd-note">{description}</p>}
      </div>
    </header>
  );
}
