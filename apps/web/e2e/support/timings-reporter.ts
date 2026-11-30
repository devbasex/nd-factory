import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FullConfig, Reporter, Suite } from "@playwright/test/reporter";
import { SCENE_ANNOTATION } from "./budget-scenes.ts";
import { SCHEDULED_FILE, type Scheduled, TIMINGS_DIR } from "./timings-files.ts";

// その実行が受け持った手数の目標のテスト（場面の注記を持つもの）を、場面と幅（プロジェクトの名前）の組で書き出す。
// この組は ND_TIMINGS_SCOPE=partial の範囲にだけ使い、full の範囲は決めない（full は BUDGET_SCENES × 幅のすべてを求める）。
// Playwright は globalSetup の後に onBegin を呼ぶので、今回の実行の ID は環境変数から読める

export default class TimingsReporter implements Reporter {
  private readonly dir: string;

  constructor(options: { dir?: string } = {}) {
    this.dir = options.dir ?? TIMINGS_DIR;
  }

  onBegin(_config: FullConfig, suite: Suite): void {
    const pairs = suite.allTests().flatMap((test) =>
      test.annotations
        .filter((a) => a.type === SCENE_ANNOTATION && a.description !== undefined)
        .map((a) => ({ scene: a.description ?? "", project: test.parent.project()?.name ?? "" })),
    );
    const scheduled: Scheduled = { run: process.env["ND_TIMINGS_RUN"] ?? "", pairs };
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, SCHEDULED_FILE), `${JSON.stringify(scheduled, null, 2)}\n`);
  }

  printsToStdio(): boolean {
    return false;
  }
}
