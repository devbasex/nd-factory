import { lazy, useContext } from "react";
import { Navigate } from "react-router";
import { SaasAdminContext } from "../../screens/admin/saas-admin.ts";
import { routePath } from "../../routes/route-table.ts";
import { routed, type ScreenProps } from "../route-screen.tsx";
import { SaasLeftContext } from "../saas-left.ts";

const AdminScreen = lazy(async () => ({ default: (await import("../../screens/admin/admin.tsx")).AdminScreen }));

const AdminRouted = routed("R26", AdminScreen);

// 設定の「SaaS 管理」。SaaS オーナーでなければ、知らない URL と同じく R2 へ移す。自分を外した後は設定の「アカウント」へ移す
export function RouteScreen(p: ScreenProps) {
  const admin = useContext(SaasAdminContext);
  const { left } = useContext(SaasLeftContext);
  if (admin === null) return <Navigate to={left ? routePath("R14") : routePath("R2")} replace />;
  return <AdminRouted {...p} />;
}
