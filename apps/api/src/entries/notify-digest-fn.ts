import { deliverDigests } from "../modules/notices/digest.ts";
import { defaultDeliverDeps } from "./notify-fn.ts";

// まとめて受け取る通知先へ、待たせた通知を送る Lambda の起点。スケジュールが数分ごとに呼ぶ。中身は modules/notices/digest.ts にある。
// 送れなかった利用者の通知は印が残り、次の回が続きから送るので、失敗しても投げない
export const handler = async (): Promise<void> => {
  await deliverDigests(defaultDeliverDeps(process.env));
};
