# 会話で選んだ AWS のアカウントとロールの控え（docs/nd-factory/detail/secrets.md の「アカウントとロールを選ぶ」）。`aws-profile` が書き、`secrets` が読む。秘密の値は入らない
aws_profiles=$work/.nd/aws-profiles.json
# 控えのプロファイルを AWS の設定に足す Python。登録した設定の後ろに足すだけで、登録した分は 1 文字も変えない。`aws-profile` と `secrets` が頭に付けて使う。
# 設定に同じ名前のプロファイルがあれば足さない（同じ区画が 2 つあると、AWS CLI は設定の全体を読めない）。元の [sso-session] が無い控えも足さない
aws_profiles_py='
import fcntl, json, os, re, sys
AWS_CONFIG, AWS_MARK = "AWS_CONFIG_FILE", "# nd-aws-profile"
AWS_FORMS = {"sso_session": r"[A-Za-z0-9._@+-]+", "account": r"[0-9]{12}", "role": r"[A-Za-z0-9_+=,.@-]{1,64}", "region": r"([a-z]{2,6}(-[a-z]{2,9}){1,2}-[0-9]{1,2})?"}
def aws_valid(p):
    return isinstance(p, dict) and all(isinstance(p.get(key), str) and re.fullmatch(form, p[key]) for key, form in AWS_FORMS.items())
def aws_name(p):
    return p["role"] + "-" + p["account"]
def aws_chosen(path):
    try:
        with open(path) as held:
            return [p for p in json.load(held) if aws_valid(p)]
    except (OSError, ValueError, TypeError):
        return []
def aws_sections(text):
    return {" ".join(re.sub("[\"\x27]", " ", name).split()) for name in re.findall(r"^\[([^\]\n]+)\]", text, re.M)}
def aws_with_profiles(text, chosen):
    sections, added = aws_sections(text), ""
    for p in chosen:
        if "profile " + aws_name(p) in sections or "sso-session " + p["sso_session"] not in sections:
            continue
        added += "[profile " + aws_name(p) + "]\nsso_session = " + p["sso_session"] + "\nsso_account_id = " + p["account"] + "\nsso_role_name = " + p["role"] + "\n"
        added += "region = " + p["region"] + "\n" if p["region"] else ""
    return text + ("" if text.endswith("\n") else "\n") + AWS_MARK + "\n" + added if added else text
# 置き場の入れ替えと、プロファイルを足すのを、同時に行わない。プロセスが終わると外れる
def lock_secrets(root):
    fcntl.flock(os.open(root, os.O_RDONLY), fcntl.LOCK_EX)
'
# 今の組の AWS の設定に、プロファイルが無く [sso-session] だけがあれば、その名前を 1 行に 1 つ出す。`aws-profile` が足した分は数えない。
# 案内は with_secrets の外でも作るので、置き場の env.sh から設定の場所を読む。名前はコマンドの例に入れるので、シェルの記号を含むものは出さない
aws_sso_sessions() {
  local config
  config=$([ ! -r "$secrets/env.sh" ] || . "$secrets/env.sh" || true; printf %s "${AWS_CONFIG_FILE-}")
  [ -r "$config" ] || return 0
  config=$(sed '/^# nd-aws-profile$/,$d' "$config")
  ! grep -qE '^\[[[:space:]]*(default[[:space:]]*\]|profile[[:space:]])' <<< "$config" || return 0
  sed -nE 's/^\[[[:space:]]*sso-session[[:space:]]+["'\'']?([A-Za-z0-9._@+-]+)["'\'']?[[:space:]]*\].*$/\1/p' <<< "$config"
}
