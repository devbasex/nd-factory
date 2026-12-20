import { type ReactNode, useMemo } from "react";
import { type Location, NavigationType, UNSAFE_LocationContext } from "react-router";

// 中の部品に、今の URL の代わりに location を読ませる。隠して残した欄（設定のチームの切り替えで残した前のチーム）を、
// 残したときの URL のまま描き、今の URL の項目に合わせて中の欄を閉じないために使う。
// React Router は場所の上書きを、親のルートの下の <Routes location> にしか公開していない。<Routes location> は
// 親のルートが一致した部分で始まる URL しか受けないので、ここでは同じ値を渡す文脈を直に使う
export function LocationAt({ location, children }: { location: Location; children: ReactNode }) {
  const value = useMemo(() => ({ location, navigationType: NavigationType.Pop }), [location]);
  return <UNSAFE_LocationContext.Provider value={value}>{children}</UNSAFE_LocationContext.Provider>;
}
