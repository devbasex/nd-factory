import { expect, type Locator } from "@playwright/test";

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
