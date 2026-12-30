import type { Settings } from "@nd-factory/contracts/settings";
import type { WebConfig } from "@nd-factory/contracts/web-config";

// 配信の置き場の config.json に書く値
export function webConfigOf(s: Settings, values: { apiUrl: string; authority: string; clientId: string; idps: WebConfig["idps"]; serviceVersion: string | undefined }): WebConfig {
  return {
    api_url: values.apiUrl,
    authority: values.authority,
    client_id: values.clientId,
    // Google か GitHub のクライアントの ID が入るまでは、フロントはログインへ送らずに設定の待ちを示す
    login_ready: s.login.google.client_id !== undefined || s.login.github?.client_id !== undefined,
    idps: values.idps,
    ...(s.web_push?.public_key ? { web_push_public_key: s.web_push.public_key } : {}),
    // 独自のドメインへ移した設置は、サインインのページで、サインインと通知の端末の追加をし直す案内を出す
    ...(s.domain ? { origin_moved: true as const } : {}),
    // フロントが見せる番号。配布物に埋めず、ここにだけ書く
    ...(values.serviceVersion === undefined ? {} : { service_version: values.serviceVersion }),
  };
}
