# シェルが始まるたびに、置き場の今の組を環境変数にする読み込みのスクリプト（docs/nd-factory/detail/secrets.md の「コンテナの中の置き場と読み込み」）。
# 値は持たない。`secrets-entry` が root で置き、非対話の bash は BASH_ENV で、対話のシェルは PROMPT_COMMAND で読む
secrets_loader=${ND_SECRETS_LOADER:-/opt/nd-session/secrets-env.sh}
# 利用者が会話の中でコマンドを入れた場所を PATH に足すスクリプト。`secrets-entry` が読み込みのスクリプトの隣に置き、with_secrets と、nd ランタイムが外から打つ sh（session-shell.ts）が読む
user_path=${secrets_loader%/*}/user-path.sh
# 渡されたシークレットとクラウドの証明の環境変数を足した環境で、コマンドに置き換わる。値を引数・tmux のコマンド・ボリュームに出さない。
# シークレットは、置き場の env.sh を bash が読んで足す（ファイルで渡す型は、環境変数にそのパスが入る）。読み込みのスクリプトがあれば BASH_ENV に
# パスだけを入れ、起こしたコマンドの中で後から始まる bash も、後から渡された組を読む。渡されていなければ、そのまま動かす。同じ名前なら、シークレットを優先する。
# gcloud は GOOGLE_APPLICATION_CREDENTIALS を読まないので、同じファイルを gcloud の設定にも渡す。
# 会話の中で入れたコマンドも見つかるよう、利用者のコマンドの場所を PATH に足す（#2440）。
# 運用上限はいつも渡す。渡さない起動は、tmux のサーバーを最初に立てた起動の値を引き継ぐ（#1900）
with_secrets() {
  python3 -c '
import json, os, sys
root, loader, limit, command = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
env = dict(os.environ, NDF_CONTEXT_LIMIT=limit)
if os.path.exists(root + "/cloud/env.json"):
    with open(root + "/cloud/env.json") as given:
        env.update(json.load(given))
if "GOOGLE_APPLICATION_CREDENTIALS" in env:
    env.setdefault("CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE", env["GOOGLE_APPLICATION_CREDENTIALS"])
env["ND_SECRETS"] = root
if os.access(loader, os.R_OK):
    env["BASH_ENV"] = loader
else:
    env.pop("BASH_ENV", None)
os.execvpe("bash", ["bash", "--norc", "-c", "[ -n \"${BASH_ENV-}\" ] || [ ! -r \"$ND_SECRETS/env.sh\" ] || . \"$ND_SECRETS/env.sh\"; [ ! -r \"$1\" ] || . \"$1\"; shift; exec \"$@\"", "bash", *command], env)' "$secrets" "$secrets_loader" "$(context_limit)" "$user_path" "$@"
}
