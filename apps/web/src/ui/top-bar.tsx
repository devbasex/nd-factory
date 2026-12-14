// 画面の上の帯。題と説明を出す。主操作を出す画面は無くなったので（#632 で R3 の「始める」を消した）、主操作の置き場は持たない
export type TopBarProps = { title: string; description?: string };

export function TopBar({ title, description }: TopBarProps) {
  return (
    <header className="nd-top">
      <div>
        <h1>{title}</h1>
        {description === undefined ? null : <p className="nd-note">{description}</p>}
      </div>
    </header>
  );
}
