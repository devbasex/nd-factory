import type { ReactNode } from "react";

// 入力欄の上の 1 行（docs/nd-factory/detail/local-conversation.md の「入力欄の上の 1 行」）。同時に出すのは 1 つだけで、どれを出すかは message-composer.tsx が決める

type DockLineProps = {
  part: string;
  role?: "alert" | "status";
  /** 行に出す文。入りきらない分は省き、押すと全文を開く */
  children: ReactNode;
  /** 開いたときだけ、文の下に出すもの */
  more?: ReactNode;
  /** 行の右に置くボタン */
  actions?: ReactNode;
  className?: string;
};

export function DockLine({ part, role, children, more = null, actions = null, className = "" }: DockLineProps) {
  return (
    <div className={`nd-dock-line ${className}`.trim()} role={role} data-part={part}>
      <details>
        <summary>{children}</summary>
        {more}
      </details>
      {actions}
    </div>
  );
}
