import { LocalSessionScreen } from "../../screens/local/local-session.tsx";
import type { RouteScreenProps } from "../operations.ts";
import { routed } from "../route-screen.tsx";
import { useLeave } from "../signout-screens.tsx";

// 手元の会話。設定の案で退会を確定したら、サインアウトの手順へ進む
function SessionBody(props: RouteScreenProps<"R17">) {
  return <LocalSessionScreen {...props} onDeleted={useLeave()} />;
}

export const RouteScreen = routed("R17", SessionBody);
