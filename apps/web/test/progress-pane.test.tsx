import { afterEach, expect, it } from "vitest";
import { useProgressPane } from "../src/screens/local/progress-pane.ts";
import { saveViews, takeViews } from "../src/sw/kept-view.ts";
import { click, render, unmountAll } from "./support/render.tsx";

afterEach(() => {
  unmountAll();
  window.localStorage.clear();
});

function Pane({ active }: { active: boolean }) {
  const { open, setClosed } = useProgressPane(active);
  return (
    <>
      <p>{open ? "開く" : "閉じる"}</p>
      <button onClick={() => setClosed(open)} />
    </>
  );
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

it("閉じると、読み直しても閉じたままで、もう一度開ける", () => {
  const first = render(<Pane active />).host;
  click(first.querySelector("button"));
  expect(first.textContent).toBe("閉じる");
  unmountAll();
  const again = render(<Pane active />).host;
  expect(again.textContent).toBe("閉じる");
  click(again.querySelector("button"));
  expect(again.textContent).toBe("開く");
});
