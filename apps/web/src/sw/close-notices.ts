// 答えた・取り下げられた依頼の、この端末に届いている通知を閉じる（フロントの側で動く）。
// 通知の tag は依頼の ID（apps/api の notices/deliver.ts）。Service Worker も通知も無いブラウザーでは何もしない

type Registrations = { getRegistration(): Promise<{ getNotifications(filter: { tag: string }): Promise<readonly { close(): void }[]> } | undefined> };

const browserWorkers = (): Registrations | undefined => (typeof navigator === "undefined" ? undefined : (navigator.serviceWorker as Registrations | undefined));

export async function closeNotices(tag: string, workers: Registrations | undefined = browserWorkers()): Promise<void> {
  try {
    const registration = await workers?.getRegistration();
    for (const notification of (await registration?.getNotifications({ tag })) ?? []) notification.close();
  } catch {
    // 閉じられなくても、通知は押せば「もう答えた」ことを出すので、答えは止めない
  }
}
