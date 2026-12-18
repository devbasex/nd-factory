import { afterEach, expect, it } from "vitest";
import { useProgressPane } from "../src/screens/local/progress-pane.ts";
import { saveViews, takeViews } from "../src/sw/kept-view.ts";
import { render, unmountAll } from "./support/render.tsx";

afterEach(unmountAll);

function Pane({ active }: { active: boolean }) {
  return <p>{useProgressPane(active).open ? "開く" : "閉じる"}</p>;
}

it("初めから開いた進捗のパネルは、実行が終わった後に新しい版へ切り替えても開いたままにする", () => {
  const first = render(<Pane active />);
  first.rerender(<Pane active={false} />);
  expect(first.host.textContent).toBe("開く");
  saveViews(window, 5);
  unmountAll();
  takeViews(window);
  expect(render(<Pane active={false} />).host.textContent).toBe("開く");
  unmountAll();
  expect(render(<Pane active={false} />).host.textContent).toBe("閉じる");
});
