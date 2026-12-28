import { type ReactNode, useContext, useMemo } from "react";
import { type Location, NavigationType, UNSAFE_LocationContext, UNSAFE_RouteContext } from "react-router";

// 中の部品に、今の URL の代わりに location を読ませる。隠して残した欄（設定のチームの切り替えで残した前のチーム）を、
// 残したときの URL のまま描き、今の URL の項目に合わせて中の欄を閉じないために使う。
// React Router は場所の上書きを、親のルートの下の <Routes location> にしか公開していない。<Routes location> は
// 親のルートが一致した部分で始まる URL しか受けないので、ここでは同じ値を渡す文脈を直に使う
export function LocationAt({ location, children }: { location: Location; children: ReactNode }) {
  const value = useMemo(() => ({ location, navigationType: NavigationType.Pop }), [location]);
  return <UNSAFE_LocationContext.Provider value={value}>{children}</UNSAFE_LocationContext.Provider>;
}

// 親のルートから切り離したルートの文脈。中の移動（?panel= を変えるなど）を、ルーターの今の URL でなく、中の部品が読む location から解く
const DETACHED = { outlet: null, matches: [], isDataRoute: false };

/**
 * パネルの中身を、そのパネルで開いた URL のまま描く（docs/nd-factory/panel-layout.md の「URL と戻る」）。location が null なら今の URL のまま描く。
 * 設定のパネルにフォーカスがある間も、会話のペインは前に開いた会話の URL で描き続け、中の移動もその会話の URL から解く。
 * ルートの文脈は、残した URL でも今の URL でもいつも切り離したものにする。React Router の useNavigate は、この文脈で使うフックを替えるので、
 * 描いている間に替えると部品のフックの並びが崩れる。今の URL か残した URL かで部品の並びも変えないので、フォーカスを戻しても中身を作り直さない
 */
export function PanelLocation({ location, children }: { location: Location | null; children: ReactNode }) {
  const current = useContext(UNSAFE_LocationContext);
  const kept = useMemo(() => (location === null ? null : { location, navigationType: NavigationType.Pop }), [location]);
  return (
    <UNSAFE_RouteContext.Provider value={DETACHED}>
      <UNSAFE_LocationContext.Provider value={kept ?? current}>{children}</UNSAFE_LocationContext.Provider>
    </UNSAFE_RouteContext.Provider>
  );
}
