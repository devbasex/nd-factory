import { lazy } from "react";
import { routed } from "../route-screen.tsx";

// Google につなぐページ（R31）は、会話に出た URL から開くときにだけ使う
const ConnectGoogleScreen = lazy(async () => ({ default: (await import("../../screens/connect-google.tsx")).ConnectGoogleScreen }));

export const RouteScreen = routed("R31", ConnectGoogleScreen);
