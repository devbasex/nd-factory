// 枠からはみ出しやすい根拠の見本（#1449）

/** 長い 1 行の文・Markdown の表・空白の無い長い文字列・長い場所とコマンドを持つ根拠（#1449）。判断資料と取り次ぎの資料の e2e で使う */
export const LONG_EVIDENCE = [
  {
    kind: "file",
    ref: `docs/${"very-long-directory-name/".repeat(6)}design.md:120-140`,
    command: `rg --line-number --context 3 ${"long-search-pattern-".repeat(6)} docs/`,
    note: "長い 1 行の段落",
    url: null,
    excerpt: "This paragraph is a single long line of Markdown that explains why the staging environment cannot be shared with the e2e runs during the release week. ".repeat(4),
    clipped: false,
    redacted: false,
  },
  {
    kind: "file",
    ref: "docs/table.md:1-3",
    command: null,
    note: "Markdown の表",
    url: null,
    excerpt: `| ${["environment", "monthly cost", "owner", "available from", "notes for the release week"].join(" | ")} |\n|${" --- |".repeat(5)}\n| ${["staging", "120 USD", "platform team", "2026-12-01", "shared with every pull request and the nightly e2e"].join(" | ")} |`,
    clipped: false,
    redacted: false,
  },
  { kind: "file", ref: "dist/bundle.js:1", command: null, note: "空白の無い長い文字列", url: null, excerpt: `const token="${"a1b2c3d4".repeat(40)}";`, clipped: false, redacted: false },
];
