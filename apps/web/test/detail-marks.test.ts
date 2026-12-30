import { expect, it } from "vitest";
import { createDetailMarks } from "../src/screens/shared/detail-marks.ts";

// 詳細の印の置き場（#3564）。書きかけの文の出し分けは、部品を描くテスト（waiting-app.test.tsx・screens.test.tsx）が見る

it("開いたときに済んでいたかは、開いている間に回答が済んでも変えず、閉じて開き直すと決め直す", () => {
  const marks = createDetailMarks();
  marks.opened("approval:a", false);
  marks.opened("approval:a", true);
  expect(marks.of("approval:a").settledAtOpen).toBe(false);
  marks.drop("approval:a");
  marks.opened("approval:a", true);
  expect(marks.of("approval:a").settledAtOpen).toBe(true);
});

it("答えた後に文を書き直すと、答えた印を外す。同じ文の書き直しでは外さない", () => {
  const marks = createDetailMarks();
  const answeredHere = () => marks.of("question:s").answers.get("q-1")?.answeredHere;
  marks.wrote("question:s", "q-1", ["送った文"]);
  marks.answered("question:s", "q-1");
  marks.wrote("question:s", "q-1", ["送った文"]);
  expect(answeredHere()).toBe(true);
  marks.wrote("question:s", "q-1", ["次の文"]);
  expect(answeredHere()).toBe(false);
});
