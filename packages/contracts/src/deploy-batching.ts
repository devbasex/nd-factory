// 反映のまとめ（docs/nd-factory/deploy-batching.md）の値。反映のパイプライン（infra）と、開発の道具（tools）が同じ値を使う

/** 反映をまとめる間隔（分）。前の反映を始めてからこの長さがたつまで、次の反映を始めない。間隔を変えるときは、この値だけを変える */
export const DEPLOY_INTERVAL_MINUTES = 60;

/** まとめの関数が、まとめの入口を閉じるときに書く理由。この理由で閉じた入口だけを自動で開ける。AWS が許すのは英数字と一部の記号だけ */
export const DEPLOY_GATE_REASON = "Closed by the deploy batching function";

/**
 * 反映の要る置き場。変えたファイルが 1 つでも当たるマージだけで、反映のパイプラインの実行が始まる。迷う置き場はここに足す。
 * 形は CodePipeline の始まりの条件の glob で、8 つまでしか書けない。
 * 変えるときは、.ndf/settings.json の verify.arrival.deploy_paths も同じ値にする
 */
export const DEPLOY_PATHS = [
  "{apps,packages}/*/*",
  "{apps,packages}/*/{src,scripts,public,data,generated,schema,session,helpers,setup}/**",
  "infra/*",
  "infra/{bin,lib,setup}/**",
  "{package.json,package-lock.json,.node-version,ndf-pin.json,tsconfig.base.json,docs/nd-factory/help.json,docs/nd-factory/help-page.json}",
  "tools/checks/src/ndf-contract-*.ts",
  "docs/{nd-factory/manual,operations}/**",
] as const;

/** 反映の要らない置き場。DEPLOY_PATHS に当たるファイルは、ここに当たっても反映の要る側になる */
export const NO_DEPLOY_PATHS = [
  "{docs,issues,tools,.github,.claude,.ndf,.githooks}/**",
  "{apps,packages}/*/{test,e2e}/**",
  "infra/test/**",
  "{.dependency-cruiser.cjs,.gitattributes,.gitignore,.gitleaks.toml,AGENTS.md,LICENSE,README.md,SECURITY.md,eslint.config.js,knip.jsonc,vitest.config.ts,vitest.integration.config.ts}",
] as const;
