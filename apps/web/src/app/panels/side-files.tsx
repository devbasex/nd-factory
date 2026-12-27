import type { FrameSessions } from "../../ui/frame/frame-chat.tsx";
import type { PanelInput } from "../session-panels.ts";
import { SideFilesScreen } from "../side-files-screen.tsx";

export const panelOf = ({ deps, state, io, side }: PanelInput): Pick<FrameSessions, "files"> => ({
  files: ({ kind, talk: seen, openEditor }) => <SideFilesScreen named deps={deps} state={state} io={io} kind={kind} talk={seen} onChoose={() => side.show("session")} onOpenEditor={openEditor} />,
});
