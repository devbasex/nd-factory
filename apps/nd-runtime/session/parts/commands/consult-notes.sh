# 材料の写しに、読んだ時刻・プロジェクトの名前・進み・入れなかった件数の案内を書く。標準入力は {read_at, projects: [{project_id, name, repositories, repositories_rest, progress, unread}]}
consult-notes)
  python3 -c '
import json, os, sys
root = sys.argv[1]
given = json.load(sys.stdin)
if not os.path.isdir(root):
    sys.exit(0)
rows = []
for p in given["projects"]:
    folder = os.path.join(root, p["project_id"])
    if not os.path.isdir(folder):
        continue
    with open(os.path.join(folder, "progress.json"), "w") as f:
        json.dump(p["progress"], f, ensure_ascii=False, indent=1)
    lines = ["# " + p["name"], "", given["read_at"] + " に読んだ写しである。", "", "- progress.json: 進み（nd-factory のフロントの進捗と同じ値）"]
    rest = p["progress"].get("rest", {})
    for key, label in (("items", "計画の項目"), ("runs", "実行")):
        if rest.get(key, 0) > 0:
            lines.append("- progress.json に入れなかった" + label + ": " + str(rest[key]) + " 件。全部は、nd-factory のフロントで、このプロジェクトのセッションの進捗を開くと、セッションごとに見る方法が出る")
    if p.get("repositories_rest", 0) > 0:
        lines.append("- 写しに入れなかったリポジトリ: " + str(p["repositories_rest"]) + " 件。全部は、nd-factory のフロントの、このプロジェクトの設定のリポジトリの一覧で見られる")
    for repo in p["repositories"]:
        base = os.path.join(folder, repo)
        if repo in p["unread"] or not os.path.isdir(base):
            lines.append("- " + repo + ": 読めなかった")
            continue
        facts = json.load(open(os.path.join(base, "facts.json")))
        lines.append("- " + repo + "/docs: 文書 " + str(facts["documents"]) + " 件（入れなかった文書 " + str(facts["documents_omitted"]) + " 件）")
        if os.path.exists(os.path.join(base, "issues.json")):
            issues = json.load(open(os.path.join(base, "issues.json")))
            lines.append("- " + repo + "/issues.json: Issue " + str(len(issues["issues"])) + " 件（開いているものと、30 日以内に閉じたもの。入れなかった Issue " + str(issues["omitted"]) + " 件）")
        if os.path.exists(os.path.join(base, "mvv.md")):
            lines.append("- " + repo + "/mvv.md: MVV")
    with open(os.path.join(folder, "README.md"), "w") as f:
        f.write("\n".join(lines) + "\n")
    rows.append("- " + p["project_id"] + "/: " + p["name"])
if rows:
    with open(os.path.join(root, "README.md"), "w") as f:
        f.write("\n".join(["# 材料の写し", "", given["read_at"] + " に読んだ写しである。相談を再開すると読み直す。", "", *rows]) + "\n")' "$work/.nd/materials" || fail 1 "材料の案内を書けません"
  ;;
