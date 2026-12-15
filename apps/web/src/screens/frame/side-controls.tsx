import { type ReactNode, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { NewSessionDialog, type NewSessionDialogProps } from "../local/new-session-dialog.tsx";
import { useShortcut } from "./shortcut.ts";

export type SideControlsProps = Pick<NewSessionDialogProps, "feed" | "teamId" | "owned"> & {
  open: boolean;
  toggle: () => void;
  // 左ペインを横に並べる幅か。偽の間はボタンを CSS が隠し、キーも取らない
  paned: boolean;
};

// 左ペインを開閉するボタン。開いている間は左ペインの上端の右に、閉じている間は本文の左の細い列に出る。閉じている間は「新しいセッション」も並べる
export function SideControls({ open, toggle, paned, ...newSession }: SideControlsProps) {
  const { t } = useI18n();
  const button = useRef<HTMLButtonElement>(null);
  const [creating, setCreating] = useState(false);
  const onToggle = () => {
    // 開閉で消える要素（左ペインの中身・「新しいセッション」）にフォーカスを残さない
    if (document.activeElement?.closest(".nd-side") != null) button.current?.focus();
    toggle();
  };
  const shortcut = useShortcut("b", onToggle, paned);
  const name = t(open ? "frame.side.close" : "frame.side.open");
  return (
    <>
      <button ref={button} type="button" className="nd-side-control" aria-label={name} title={`${name} (${shortcut})`} onClick={onToggle} data-part="side-toggle">
        <ControlIcon>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M9 4v16" />
        </ControlIcon>
      </button>
      {open ? null : (
        <button
          type="button"
          className="nd-side-control"
          aria-label={t("local.list.new.action")}
          title={t("local.list.new.action")}
          aria-haspopup="dialog"
          onClick={() => setCreating(true)}
          data-part="side-new-session"
        >
          <ControlIcon>
            <path d="M12 5v14M5 12h14" />
          </ControlIcon>
        </button>
      )}
      <NewSessionDialog open={creating} onClose={() => setCreating(false)} {...newSession} />
    </>
  );
}

function ControlIcon({ children }: { children: ReactNode }) {
  return (
    <svg className="nd-icon" viewBox="0 0 24 24" aria-hidden="true">
      {children}
    </svg>
  );
}
