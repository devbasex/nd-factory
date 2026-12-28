// data/feature-flags/ から scripts/build-feature-flags.ts が作る。手で直さない

export const FLAG_DEFINITIONS = {
  "notice.web_push": { descriptionKey: "feature_flag.notice_web_push", defaultValue: true, kind: "ops", removeBy: null, issue: "#1686" },
  "notice.slack": { descriptionKey: "feature_flag.notice_slack", defaultValue: true, kind: "ops", removeBy: null, issue: "#1686" },
  "onboarding": { descriptionKey: "feature_flag.onboarding", defaultValue: true, kind: "release", removeBy: "2027-03-21", issue: "#1813" },
  "mission_scenarios": { descriptionKey: "feature_flag.mission_scenarios", defaultValue: true, kind: "release", removeBy: "2027-03-23", issue: "#2199" },
  "local_browser": { descriptionKey: "feature_flag.local_browser", defaultValue: true, kind: "release", removeBy: "2027-03-23", issue: "#2206" },
  "session_move": { descriptionKey: "feature_flag.session_move", defaultValue: true, kind: "release", removeBy: "2027-03-24", issue: "#2247" },
  "context_extension": { descriptionKey: "feature_flag.context_extension", defaultValue: true, kind: "release", removeBy: "2027-03-24", issue: "#2333" },
  "element_pick": { descriptionKey: "feature_flag.element_pick", defaultValue: true, kind: "release", removeBy: "2027-03-25", issue: "#2362" },
  "mission_token": { descriptionKey: "feature_flag.mission_token", defaultValue: true, kind: "release", removeBy: "2027-03-25", issue: "#2498" },
  "connectors": { descriptionKey: "feature_flag.connectors", defaultValue: false, kind: "release", removeBy: "2027-03-25", issue: "#2412" },
  "connectors.notion": { descriptionKey: "feature_flag.connectors_notion", defaultValue: false, kind: "ops", removeBy: null, issue: "#2412" },
  "acceptance_tests": { descriptionKey: "feature_flag.acceptance_tests", defaultValue: true, kind: "release", removeBy: "2027-03-26", issue: "#2520" },
  "message_history": { descriptionKey: "feature_flag.message_history", defaultValue: true, kind: "release", removeBy: "2027-03-27", issue: "#2783" },
  "terminal_panel": { descriptionKey: "feature_flag.terminal_panel", defaultValue: true, kind: "release", removeBy: "2027-03-27", issue: "#1592" },
  "local_environment": { descriptionKey: "feature_flag.local_environment", defaultValue: false, kind: "release", removeBy: "2027-03-27", issue: "#2792" },
  "machine_detach": { descriptionKey: "feature_flag.machine_detach", defaultValue: true, kind: "release", removeBy: "2027-03-27", issue: "#2814" },
  "plugins": { descriptionKey: "feature_flag.plugins", defaultValue: true, kind: "release", removeBy: "2027-03-27", issue: "#2961" },
  "session_pause": { descriptionKey: "feature_flag.session_pause", defaultValue: false, kind: "release", removeBy: "2027-03-27", issue: "#1847" },
  "problem_report": { descriptionKey: "feature_flag.problem_report", defaultValue: false, kind: "release", removeBy: "2027-03-27", issue: "#2817" },
  "guide.beginner_mode": { descriptionKey: "feature_flag.guide_beginner_mode", defaultValue: false, kind: "release", removeBy: "2027-03-28", issue: "#1706" },
} as const;
