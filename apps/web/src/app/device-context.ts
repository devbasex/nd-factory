import { createContext } from "react";
import type { DeviceProblem } from "./device-problem.tsx";
import type { DeviceView } from "./device-view.ts";

// ルーターは 1 度だけ作るので、後から開く端末のデータは文脈で渡す
export const DeviceContext = createContext<DeviceView | undefined>(undefined);

// 端末のデータを開いている途中か。開けなかった後は false
export const DeviceOpeningContext = createContext(false);

// 帯で示す、端末のデータを使えない理由
export const DeviceProblemContext = createContext<DeviceProblem | null>(null);
