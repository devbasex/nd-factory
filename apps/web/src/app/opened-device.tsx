import { type ReactNode, useEffect, useState } from "react";
import type { AppDeps, ReadyState } from "./app-deps.ts";
import { DeviceContext, DeviceOpeningContext, DeviceProblemContext } from "./device-context.ts";
import { type DeviceProblem, keepOpening } from "./device-problem.tsx";
import type { DeviceView } from "./device-view.ts";

/** 端末のデータを開いて使う。offlineData が無ければ開かない */
export function useOpenedDevice(offlineData: AppDeps["offlineData"], api: ReadyState["api"]) {
  const [device, setDevice] = useState<DeviceView>();
  const [deviceOpening, setDeviceOpening] = useState(offlineData !== undefined);
  const [deviceProblem, setDeviceProblem] = useState<DeviceProblem | null>(null);
  useEffect(() => {
    if (offlineData === undefined) return;
    let stop: (() => void) | undefined;
    // 開けない間は端末のデータを使わずに続け、間を空けて開き直す。直らなければ帯で理由を示す
    const stopOpening = keepOpening({
      open: () => offlineData.open(api),
      opened(view) {
        stop = view.start();
        setDevice(view);
        setDeviceOpening(false);
        setDeviceProblem(null);
      },
      failed(shown) {
        setDeviceOpening(false);
        setDeviceProblem(shown);
      },
      timers: window,
    });
    return () => {
      stopOpening();
      stop?.();
    };
  }, [offlineData, api]);
  return { device, deviceOpening, deviceProblem };
}

/** 開いた端末のデータと、開いている途中か・開けない理由を、下の部品へ渡す */
export function OpenedDeviceProvider({ value: { device, deviceOpening, deviceProblem }, children }: { value: ReturnType<typeof useOpenedDevice>; children: ReactNode }) {
  return (
    <DeviceContext value={device}>
      <DeviceOpeningContext value={deviceOpening}>
        <DeviceProblemContext value={deviceProblem}>{children}</DeviceProblemContext>
      </DeviceOpeningContext>
    </DeviceContext>
  );
}
