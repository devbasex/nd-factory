import type { GuideMode } from "@nd-factory/contracts/values";
import { createContext } from "react";
import type { DisplaySettings, LinkLogin } from "../screens/me.tsx";

// R14 が保存した言語と時刻帯を、フロント全体へ反映する口
export const SettingsContext = createContext<((settings: DisplaySettings) => void) | undefined>(undefined);

/** アカウントの設定の進め方と、R14 で選んだ進め方をフロント全体へすぐ反映する口 */
export const GuideModeContext = createContext<{ mode: GuideMode; show: (mode: GuideMode) => void }>({ mode: "standard", show: () => {} });

// R14 のつなぐ入口。起動が受けた連携の戻りは 1 度だけ使うので、ログインの間に 1 つだけ作る
export const LinkContext = createContext<LinkLogin | undefined>(undefined);
