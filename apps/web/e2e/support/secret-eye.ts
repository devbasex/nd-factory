import { expect, type Locator, type Page } from "@playwright/test";

/** 伏せた欄（ui/text-field.tsx の secret）の目のボタンを、マウスとキーボードで押し、見せて隠せることと、カーソルの位置が残ることを確かめる */
export async function checkSecretEye(scope: Locator, field: Locator, value: string): Promise<void> {
  const show = scope.getByRole("button", { name: "入力した値を表示" });
  const hide = scope.getByRole("button", { name: "入力した値を隠す" });
  const caret = () => field.evaluate((e: HTMLInputElement) => [e.selectionStart, e.selectionEnd]);
  const looks = async (type: string) => {
    await expect(field).toHaveAttribute("type", type);
    await expect(field).toHaveValue(value);
    expect(await caret()).toEqual([3, 3]);
  };
  await field.fill(value);
  await field.evaluate((e: HTMLInputElement) => e.setSelectionRange(3, 3));
  await looks("password");

  // ボタンは欄の右端の中にある
  const [box, eye] = [(await field.boundingBox())!, (await show.boundingBox())!];
  expect(eye.x).toBeGreaterThan(box.x + box.width / 2);
  expect(eye.x + eye.width).toBeLessThanOrEqual(box.x + box.width + 1);

  await show.click();
  await looks("text");
  await expect(field).toBeFocused();
  await hide.click();
  await looks("password");
  await expect(field).toBeFocused();

  await field.press("Tab");
  await expect(show).toBeFocused();
  await show.press("Enter");
  await looks("text");
  await expect(hide).toBeFocused();
  await hide.press("Space");
  await looks("password");
}

/** この端末の localStorage・sessionStorage・IndexedDB・URL・HTML のうち、値の平文がある所 */
export const placesOf = (page: Page, value: string): Promise<string[]> =>
  page.evaluate(async (value) => {
    const found: string[] = [];
    const look = (place: string, data: unknown) => {
      if ((JSON.stringify(data) ?? "").includes(value)) found.push(place);
    };
    look("localStorage", { ...localStorage });
    look("sessionStorage", { ...sessionStorage });
    look("url", location.href);
    look("html", document.documentElement.outerHTML);
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name!);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      for (const store of db.objectStoreNames) {
        const rows = await new Promise((resolve, reject) => {
          const all = db.transaction(store).objectStore(store).getAll();
          all.onsuccess = () => resolve(all.result);
          all.onerror = () => reject(all.error);
        });
        look(`${name}/${store}`, rows);
      }
      db.close();
    }
    return found;
  }, value);
