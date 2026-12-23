#!/usr/bin/env bash
# tools/worktree/worktree.sh 自测（AGENT-RULES「工作树生命周期」）。
#
# 在**临时克隆**里跑完整生命周期，不触碰真实仓库、不推送任何远端：
#   create → init（独立安装）→ verify（合成门禁）→ deliver → integrate → cleanup
# 覆盖输入注入、并发 create/verify、身份/分支归属、脏树、报告失败、重任务限额、基线例外与 PR 清理。
#
# 用法：bash tools/worktree/worktree-selftest.sh [-v]
set -uo pipefail

REPO_SRC="$(cd "$(dirname "$0")/../.." && pwd)"
VERBOSE="${1:-}"
PASS=0; FAIL=0
TMP="$(mktemp -d "${TMPDIR:-/tmp}/dsh-wt-selftest.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

say() { printf '%s\n' "$*"; }
run() { # run <描述> <期望退出码0|非0> <命令...>
  local desc="$1" expect="$2"; shift 2
  local out rc
  out="$("$@" 2>&1)"; rc=$?
  if { [ "$expect" = "0" ] && [ "$rc" -eq 0 ]; } || { [ "$expect" = "fail" ] && [ "$rc" -ne 0 ]; }; then
    PASS=$((PASS+1)); say "  PASS  $desc"
    [ "$VERBOSE" = "-v" ] && printf '%s\n' "$out" | sed 's/^/        /'
  else
    FAIL=$((FAIL+1)); say "  FAIL  $desc (期望 ${expect}，实际 exit=$rc)"
    printf '%s\n' "$out" | sed 's/^/        /'
  fi
}
section() { say ""; say "── $* ──"; }
run_fail_with() { # run_fail_with <描述> <期望输出片段> <命令...>：既要求失败，又要求失败原因匹配
  local desc="$1" want="$2"; shift 2
  local out rc
  out="$("$@" 2>&1)"; rc=$?
  # 用 here-string 代替管道：selftest 开启了 pipefail，grep -q 提前退出可能让上游
  # printf 收到 SIGPIPE 而把已命中的用例误判为失败。
  if [ "$rc" -ne 0 ] && grep -qF -- "$want" <<<"$out"; then
    PASS=$((PASS+1)); say "  PASS  $desc"
    [ "$VERBOSE" = "-v" ] && printf '%s\n' "$out" | sed 's/^/        /'
  else
    FAIL=$((FAIL+1)); say "  FAIL  $desc (期望失败且包含「$want」，实际 exit=$rc)"
    printf '%s\n' "$out" | sed 's/^/        /'
  fi
}
slot_is_locked() { # exclusive try fails while any shared/exclusive holder owns the lock
  local f="$1"
  exec 5>"$f"
  if flock -n 5; then flock -u 5; exec 5>&-; return 1; fi
  exec 5>&-
  return 0
}

# 合成 GitHub PR JSON payload（经 DSH_WT_TEST_PR_JSON 注入；走与真实 payload 完全相同的
# base/head/SHA/merged 校验，仅用于自测，不绕过任何校验）。
# 参数：<PR> <head SHA> <head ref> <base ref> <merge SHA> [state] [merged_at|-] [head repo] [base repo]
pr_payload_json() {
  python3 - "$@" <<'PY'
import json,sys
pr,head_sha,head_ref,base_ref,merge_sha=sys.argv[1:6]
state=sys.argv[6] if len(sys.argv) > 6 else "closed"
merged_at=sys.argv[7] if len(sys.argv) > 7 else "2026-12-23T00:00:00Z"
if merged_at in ("", "-", "null"):
    merged_at=None
head_repo=sys.argv[8] if len(sys.argv) > 8 else "marktrue-ahu/dsh-mobile-remote"
base_repo=sys.argv[9] if len(sys.argv) > 9 else "201222-L/dsh-mobile-remote"
print(json.dumps({
    "number": int(pr),
    "state": state,
    "merged_at": merged_at,
    "merge_commit_sha": merge_sha,
    "base": {"ref": base_ref, "repo": {"full_name": base_repo}},
    "head": {"ref": head_ref, "sha": head_sha, "repo": {"full_name": head_repo}},
}))
PY
}

# ── 夹具：临时克隆 + main 上游镜像与 github/develop PR 目标 ──
CLONE="$TMP/repo"
git clone --no-hardlinks --quiet "$REPO_SRC" "$CLONE" || { say "克隆失败"; exit 1; }
cd "$CLONE"
git fetch --quiet origin 'refs/heads/*:refs/remotes/origin/*' 2>/dev/null || true
MAIN_SHA="$(git rev-parse origin/main 2>/dev/null || git rev-parse origin/develop)"
git branch -f main "$MAIN_SHA" >/dev/null
git update-ref refs/remotes/github/main "$MAIN_SHA"   # 模拟 main 上游镜像；create 不再以它为基线
git checkout --quiet develop

# 假 github 远端：本地裸仓库，让 create 的 `git fetch github` 离线且可控
GITHUB_BARE="$TMP/github.git"
git init --bare --quiet "$GITHUB_BARE"
if git remote | grep -qx github; then git remote set-url github "$GITHUB_BARE"
else git remote add github "$GITHUB_BARE"; fi

# 被测脚本可能是尚未提交的新文件：拷进克隆的 tools/worktree/ 并提交到 **develop**（不是 main）
mkdir -p "$CLONE/tools/worktree"
cp -p "$REPO_SRC/tools/worktree/worktree.sh" "$REPO_SRC/tools/worktree/worktree-selftest.sh" "$CLONE/tools/worktree/"
cp -p "$REPO_SRC/tools/proxy-env.sh" "$CLONE/tools/proxy-env.sh"
git add tools/worktree/worktree.sh tools/worktree/worktree-selftest.sh tools/proxy-env.sh >/dev/null 2>&1
git -c user.email=selftest@local -c user.name=selftest commit -qm "test: selftest fixture" >/dev/null 2>&1

# main 始终只是 origin/main 的镜像；生命周期工具只从 develop 版本化与运行。
if git rev-parse --verify --quiet origin/main >/dev/null; then
  git checkout --quiet -B main origin/main
else
  git branch -f main develop >/dev/null
fi
git checkout --quiet develop
git push --quiet "$GITHUB_BARE" main:refs/heads/main
git push --quiet "$GITHUB_BARE" develop:refs/heads/develop
git fetch --quiet github
MAIN_SHA="$(git rev-parse main)"
DEVELOP_SHA="$(git rev-parse develop)"

# 自测用状态目录/工作树目录：全部隔离在 TMP，不碰真实状态
export DSH_WT_MAIN="$CLONE"
export DSH_WT_ROOT="$TMP/worktrees"
export DSH_WT_STATE="$TMP/state"
export DSH_WT_ALLOW_SYNTHETIC=1
export DSH_WT_SYNTHETIC_GATES=1
export DSH_SESSION_ID="selftest-writer"
WT="$CLONE/tools/worktree/worktree.sh"

say "worktree.sh 自测（临时克隆：$CLONE）"
say "feature 基线 develop = $(git rev-parse --short develop)"

section "代理环境：NO_PROXY 自动补本机回环（issue #57）"
PROXY_HELPER="$CLONE/tools/proxy-env.sh"
mkdir -p "$TMP/proxy"
printf 'DSH_PROXY_ENABLED=1\nDSH_PROXY_HTTP=http://proxy.local:8080\n' > "$TMP/proxy/http.env"
printf 'DSH_PROXY_ENABLED=1\nDSH_PROXY_SOCKS=socks5://proxy.local:1080\n' > "$TMP/proxy/socks.env"
printf 'DSH_PROXY_ENABLED=0\nDSH_PROXY_HTTP=http://proxy.local:8080\n' > "$TMP/proxy/disabled.env"
run "未配置 .env 时不设置任何代理变量" 0 \
  env -i PATH="$PATH" HOME="$TMP/proxy" bash -c \
  '. "$1"; apply_proxy_env "$2"; test -z "${HTTP_PROXY:-}" && test -z "${NO_PROXY:-}" && test -z "${ALL_PROXY:-}"' \
  _ "$PROXY_HELPER" "$TMP/proxy/missing.env"
run "HTTP 代理时补 NO_PROXY 的 127.0.0.1/localhost/::1" 0 \
  env -i PATH="$PATH" HOME="$TMP/proxy" bash -c \
  '. "$1"; apply_proxy_env "$2"; [ "$HTTP_PROXY" = "http://proxy.local:8080" ] && [ "$NO_PROXY" = "127.0.0.1,localhost,::1" ]' \
  _ "$PROXY_HELPER" "$TMP/proxy/http.env"
run "已有 NO_PROXY 保留并且只追加缺失项" 0 \
  env -i PATH="$PATH" HOME="$TMP/proxy" NO_PROXY="corp.example.com,127.0.0.1" bash -c \
  '. "$1"; apply_proxy_env "$2"; [ "$NO_PROXY" = "corp.example.com,127.0.0.1,localhost,::1" ]' \
  _ "$PROXY_HELPER" "$TMP/proxy/http.env"
run "SOCKS 代理同样补 NO_PROXY 并设置 Gradle socks 参数" 0 \
  env -i PATH="$PATH" HOME="$TMP/proxy" bash -c \
  '. "$1"; apply_proxy_env "$2"; [ "$ALL_PROXY" = "socks5://proxy.local:1080" ] && [ "$NO_PROXY" = "127.0.0.1,localhost,::1" ] && printf "%s" "$GRADLE_OPTS" | grep -q -- "-DsocksProxyHost=proxy.local"' \
  _ "$PROXY_HELPER" "$TMP/proxy/socks.env"
run "DSH_PROXY_ENABLED=0 时完全不设代理" 0 \
  env -i PATH="$PATH" HOME="$TMP/proxy" bash -c \
  '. "$1"; apply_proxy_env "$2"; test -z "${HTTP_PROXY:-}" && test -z "${NO_PROXY:-}" && test -z "${ALL_PROXY:-}"' \
  _ "$PROXY_HELPER" "$TMP/proxy/disabled.env"

section "工具链路径集中到 .env（issue #51）"
printf 'DSH_FLUTTER_SDK=/opt/flutter\nDSH_JAVA_HOME=/opt/jdk\nDSH_ANDROID_HOME=/opt/android\nDSH_PUB_CACHE=/opt/pub\nDSH_GRADLE_USER_HOME=/opt/gradle\n' > "$TMP/proxy/toolchain.env"
run "未配置工具链时回退脚本内置约定值" 0 \
  env -i PATH="$PATH" HOME="$TMP/proxy" bash -c \
  '. "$1"; apply_toolchain_env "$2"; [ "$FLUTTER_ROOT" = "/home/mark/sdk/flutter" ] && [ "$JAVA_HOME" = "/home/mark/sdk/jdk17" ] && [ "$ANDROID_HOME" = "/home/mark/sdk/android" ] && [ "$ANDROID_SDK_ROOT" = "/home/mark/sdk/android" ] && [ "$PUB_CACHE" = "$HOME/.pub-cache" ] && [ "$GRADLE_USER_HOME" = "$HOME/.gradle" ]' \
  _ "$PROXY_HELPER" "$TMP/proxy/missing.env"
run ".env 覆盖 SDK 路径且 ANDROID_SDK_ROOT 跟随" 0 \
  env -i PATH="$PATH" HOME="$TMP/proxy" bash -c \
  '. "$1"; apply_toolchain_env "$2"; [ "$FLUTTER_ROOT" = "/opt/flutter" ] && [ "$JAVA_HOME" = "/opt/jdk" ] && [ "$ANDROID_HOME" = "/opt/android" ] && [ "$ANDROID_SDK_ROOT" = "/opt/android" ] && [ "$PUB_CACHE" = "/opt/pub" ] && [ "$GRADLE_USER_HOME" = "/opt/gradle" ] && [ "$DSH_GRADLE_WRAPPER" = "/opt/flutter/bin/cache/artifacts/gradle_wrapper" ]' \
  _ "$PROXY_HELPER" "$TMP/proxy/toolchain.env"
run "重复 apply 不累积 PATH 且代理同源自 .env" 0 \
  env -i PATH="$PATH" HOME="$TMP/proxy" bash -c \
  '. "$1"; apply_toolchain_env "$2"; apply_toolchain_env "$2"; p="$PATH"; for d in /opt/flutter/bin /opt/jdk/bin /opt/android/platform-tools; do n=$(printf "%s" "$p" | tr ":" "\n" | grep -cxF -- "$d"); [ "$n" = 1 ] || exit 1; done; [ -z "${HTTP_PROXY:-}" ]' \
  _ "$PROXY_HELPER" "$TMP/proxy/toolchain.env"
run "worktree.sh 不再内联机器特定 SDK 路径" 0 \
  bash -c 'test "$(grep -c "/home/mark/sdk/" "$1")" = 0' _ "$WT"
if [ "$(id -u)" != "0" ]; then
  : > "$TMP/proxy/unreadable.env"; chmod 000 "$TMP/proxy/unreadable.env"
  run_fail_with "不可读 .env 时 fail-closed 并提示权限" "不可读" \
    env -i PATH="$PATH" HOME="$TMP/proxy" bash -c \
    '. "$1"; apply_toolchain_env "$2"' _ "$PROXY_HELPER" "$TMP/proxy/unreadable.env"
  chmod 600 "$TMP/proxy/unreadable.env"
fi

section "create 输入边界与并发登记"
INJECTION_MARKER="$TMP/python-injection-ran"
INJECTED_WRITER="\", \"evil\": __import__(\"os\").system(\"touch $INJECTION_MARKER\"), \"z\": \""
run "Python 代码注入 writer 被拒绝" fail bash "$WT" create 899 injection-probe --writer "$INJECTED_WRITER"
[ ! -e "$INJECTION_MARKER" ] && { PASS=$((PASS+1)); say "  PASS  注入载荷未执行"; } || { FAIL=$((FAIL+1)); say "  FAIL  writer 输入执行了代码"; }

# 两个不同短名并发创建同 issue，只能有一个取得登记与建树权。
bash "$WT" create 898 race-a >"$TMP/create-a.log" 2>&1 & CREATE_A=$!
bash "$WT" create 898 race-b >"$TMP/create-b.log" 2>&1 & CREATE_B=$!
wait "$CREATE_A"; RC_A=$?; wait "$CREATE_B"; RC_B=$?
SUCCESSES=0; [ "$RC_A" -eq 0 ] && SUCCESSES=$((SUCCESSES+1)); [ "$RC_B" -eq 0 ] && SUCCESSES=$((SUCCESSES+1))
[ "$SUCCESSES" -eq 1 ] && { PASS=$((PASS+1)); say "  PASS  同 issue 并发 create 仅一个成功"; } || { FAIL=$((FAIL+1)); say "  FAIL  同 issue 并发 create 成功数=$SUCCESSES"; }
[ "$(find "$DSH_WT_ROOT" -maxdepth 1 -type d -name 'issue-898-*' | wc -l)" -eq 1 ] \
  && { PASS=$((PASS+1)); say "  PASS  并发 create 只留下一个工作树"; } || { FAIL=$((FAIL+1)); say "  FAIL  并发 create 留下孤儿工作树"; }
run "issue 路径穿越被拒" fail bash "$WT" create ../../pwn safe
run "非法短名被拒" fail bash "$WT" create 901 Bad_Name
run "缺参数被拒" fail bash "$WT" create 900
run "--kind 缺值立即拒绝" fail bash "$WT" create 901 safe --kind
run "--writer 缺值立即拒绝" fail bash "$WT" create 901 safe --writer
run "create 建树成功" 0 bash "$WT" create 900 selftest-one
run "重复 create 被拒" fail bash "$WT" create 900 selftest-one
WT1="$DSH_WT_ROOT/issue-900-selftest-one"
[ -d "$WT1" ] && { PASS=$((PASS+1)); say "  PASS  工作树目录已创建"; } || { FAIL=$((FAIL+1)); say "  FAIL  工作树目录缺失"; }
[ "$(git -C "$WT1" rev-parse --abbrev-ref HEAD)" = "feature/selftest-one" ] \
  && { PASS=$((PASS+1)); say "  PASS  分支名正确"; } || { FAIL=$((FAIL+1)); say "  FAIL  分支名错误"; }
[ "$(git -C "$WT1" rev-parse HEAD)" = "$DEVELOP_SHA" ] \
  && { PASS=$((PASS+1)); say "  PASS  功能分支从 develop 起步"; } || { FAIL=$((FAIL+1)); say "  FAIL  功能分支未从 develop 起步"; }
python3 - "$DSH_WT_STATE/tasks/900.json" "$DEVELOP_SHA" <<'PY'
import json,sys
task,sha=sys.argv[1:3]
data=json.load(open(task))
assert data.get("baseline")==sha, data
assert data.get("baseline_ref")=="develop", data
PY
[ "$?" -eq 0 ] && { PASS=$((PASS+1)); say "  PASS  任务基线登记为 develop"; } || { FAIL=$((FAIL+1)); say "  FAIL  任务基线未登记 develop"; }
# 无 --base 时不得出现依赖字段：普通任务不能被误标为"依赖分支例外".
run "无 --base 时不登记依赖分支" 0 python3 -c '
import json,sys
d=json.load(open(sys.argv[1])); assert "depends_on" not in d, d' "$DSH_WT_STATE/tasks/900.json"

section "upstream-main target 从 main 镜像建干净分支"
run "create 接受 --target upstream-main" 0 bash "$WT" create 904 upstream-probe --target upstream-main
WT_UPSTREAM="$DSH_WT_ROOT/issue-904-upstream-probe"
if [ -d "$WT_UPSTREAM" ]; then
  [ "$(git -C "$WT_UPSTREAM" rev-parse --abbrev-ref HEAD)" = "upstream/upstream-probe" ] \
    && { PASS=$((PASS+1)); say "  PASS  上游分支使用 upstream/* 前缀"; } \
    || { FAIL=$((FAIL+1)); say "  FAIL  上游分支前缀错误"; }
  [ "$(git -C "$WT_UPSTREAM" rev-parse HEAD)" = "$MAIN_SHA" ] \
    && { PASS=$((PASS+1)); say "  PASS  上游分支从 main 镜像起步"; } \
    || { FAIL=$((FAIL+1)); say "  FAIL  上游分支没有从 main 镜像起步"; }
  python3 - "$DSH_WT_STATE/tasks/904.json" "$MAIN_SHA" <<'PY'
import json,sys
task,sha=sys.argv[1:3]
data=json.load(open(task))
assert data.get("target")=="upstream-main", data
assert data.get("baseline")==sha and data.get("baseline_ref")=="main", data
PY
  [ "$?" -eq 0 ] && { PASS=$((PASS+1)); say "  PASS  上游任务登记 main 基线与目标"; } || { FAIL=$((FAIL+1)); say "  FAIL  上游任务元数据不正确"; }
else
  FAIL=$((FAIL+1)); say "  FAIL  upstream-main 工作树未创建";
fi
run "create 第二条 upstream-main 任务（用于 base=develop 合并验收）" 0 bash "$WT" create 909 dev-probe --target upstream-main
WT_UPSTREAM_DEV="$DSH_WT_ROOT/issue-909-dev-probe"
[ -d "$WT_UPSTREAM_DEV" ] && [ "$(git -C "$WT_UPSTREAM_DEV" rev-parse --abbrev-ref HEAD)" = "upstream/dev-probe" ] \
  && { PASS=$((PASS+1)); say "  PASS  第二条 upstream 工作树已创建（upstream/dev-probe）"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  第二条 upstream 工作树未创建"; }
run "upstream-main 禁止依赖 develop feature 分支" fail bash "$WT" create 905 unsafe-base --target upstream-main --base feature/selftest-one

section "develop 基线决策文件继承，但 feature PR 不得改动它们"
run "develop 基线确实含决策文档（用例非空跑）" 0 bash -c 'git -C "$1" ls-tree -r --name-only "$2" -- AGENTS.md CONTEXT.md docs/adr docs/agents docs/design | grep -q .' _ "$CLONE" "$DEVELOP_SHA"
for f in AGENTS.md AGENT-RULES.md CONTEXT.md docs/adr docs/agents docs/design; do
  git -C "$WT1" diff --quiet "$DEVELOP_SHA" HEAD -- "$f" \
    && { PASS=$((PASS+1)); say "  PASS  feature diff 未改动 $f"; } \
    || { FAIL=$((FAIL+1)); say "  FAIL  feature diff 改动了 $f"; }
done

section "依赖分支例外（--base）"
# 造一个「未合入 develop 的依赖分支」：从 develop 开分支并加一个提交，模拟 issue #14 的情形。
DEP_BRANCH="feature/dep-probe"
git -C "$CLONE" branch -f "$DEP_BRANCH" develop >/dev/null 2>&1
DEP_WT="$TMP/depbuild"
git -C "$CLONE" worktree add -q "$DEP_WT" "$DEP_BRANCH" >/dev/null 2>&1
echo "dep-marker" > "$DEP_WT/dep-only.txt"
git -C "$DEP_WT" add -A >/dev/null 2>&1
git -C "$DEP_WT" -c user.email=t@t -c user.name=t commit -qm "test: dependency branch content" >/dev/null 2>&1
git -C "$CLONE" worktree remove --force "$DEP_WT" >/dev/null 2>&1
DEP_SHA="$(git -C "$CLONE" rev-parse "$DEP_BRANCH")"
run "--base 指向不存在的分支被拒" fail bash "$WT" create 890 nobase --base feature/does-not-exist
run "--base 拒绝非分支形式的取值" fail bash "$WT" create 890 badbase --base main
run "--base 拒绝任意 rev（防绕过）" fail bash "$WT" create 890 revbase --base "$DEP_SHA"
run "--base 已在 develop 上的分支被拒" fail bash "$WT" create 890 ancestor --base feature/selftest-one
run "--base 建树成功" 0 bash "$WT" create 891 baseprobe --base "$DEP_BRANCH"
WT_BASE="$DSH_WT_ROOT/issue-891-baseprobe"
[ "$(git -C "$WT_BASE" rev-parse HEAD)" = "$DEP_SHA" ] \
  && { PASS=$((PASS+1)); say "  PASS  工作树起点等于依赖分支 SHA"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  起点不是依赖分支 SHA"; }
[ -f "$WT_BASE/dep-only.txt" ] \
  && { PASS=$((PASS+1)); say "  PASS  依赖分支的文件确实存在于新树（用例非空跑）"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  依赖分支内容缺失"; }
# 关键语义：baseline 指创建工作树时的 develop，依赖分支另记。
TASK_BASE="$DSH_WT_STATE/tasks/891.json"
python3 - "$TASK_BASE" "$DEVELOP_SHA" "$DEP_BRANCH" "$DEP_SHA" <<'PY' \
  && { PASS=$((PASS+1)); say "  PASS  baseline 指向 develop，并登记依赖分支与其 SHA"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  baseline/依赖分支登记不正确"; }
import json,sys
p,develop_sha,dep,dep_sha=sys.argv[1:5]
d=json.load(open(p))
assert d.get("baseline")==develop_sha, ("baseline 不是 develop", d.get("baseline"), develop_sha)
assert d.get("baseline_ref")=="develop", d.get("baseline_ref")
assert d.get("depends_on")==dep, d.get("depends_on")
assert d.get("depends_on_sha")==dep_sha, d.get("depends_on_sha")
PY
run "status 显示依赖分支例外" 0 bash -c 'bash "$1" status 891 | grep -q "依赖分支"' _ "$WT"

section "init 归属、子目录检查与独立产物"
cd "$WT1" || { say "  FAIL  无法进入工作树 $WT1"; exit 1; }
run "异身份 init 被拒" fail env DSH_SESSION_ID=other-agent bash "$WT" init
mkdir -p "$TMP/profile-node-modules"
ln -s "$TMP/profile-node-modules" "$WT1/node_modules"
run "从 Flutter 子目录 init 仍拒绝根 node_modules 软链" fail bash -c 'cd "$1/dsh-mobile-app" && bash "$2" init' _ "$WT1" "$WT"
rm "$WT1/node_modules"
mkdir -p "$TMP/shared-dart"
ln -s "$TMP/shared-dart" "$WT1/dsh-mobile-app/.dart_tool"
run "从子目录 init 拒绝 .dart_tool 目录软链" fail bash -c 'cd "$1/dsh-mobile-app" && bash "$2" init' _ "$WT1" "$WT"
rm "$WT1/dsh-mobile-app/.dart_tool"
mkdir -p "$TMP/shared-build" "$WT1/dsh-mobile-app/build/outputs"
ln -s "$TMP/shared-build" "$WT1/dsh-mobile-app/build/outputs/shared"
run "init 拒绝 build 子目录指向外部工作树的嵌套软链" fail bash "$WT" init
rm -rf "$WT1/dsh-mobile-app/build"
run "owner init 完成独立依赖与 wrapper 准备" 0 bash "$WT" init
# 回归 BLOCKING：安装后才出现的跨树软链必须被发现（file: 本地依赖会软链到树外）。
EXTERNAL_DEP="$TMP/external-local-dep"
mkdir -p "$EXTERNAL_DEP"
printf '{"name":"selftest-external","version":"1.0.0","main":"index.js"}\n' > "$EXTERNAL_DEP/package.json"
printf 'module.exports=1\n' > "$EXTERNAL_DEP/index.js"
PKG_BAK="$TMP/package.json.bak"
cp "$WT1/package.json" "$PKG_BAK"
python3 - "$WT1/package.json" "$EXTERNAL_DEP" <<'PY'
import json,sys
p,dep=sys.argv[1:]
with open(p,encoding="utf-8") as f: doc=json.load(f)
doc.setdefault("dependencies",{})["selftest-external"]="file:"+dep
with open(p,"w",encoding="utf-8") as f: json.dump(doc,f,indent=2); f.write("\n")
PY
git -C "$WT1" add package.json >/dev/null 2>&1
git -C "$WT1" -c user.email=t@t -c user.name=t commit -qm "test: local file dependency" >/dev/null 2>&1
run "安装产生树外软链时 init 必须失败" fail bash "$WT" init
LINKED="$(find "$WT1/node_modules" -maxdepth 1 -type l -name 'selftest-external' -print -quit 2>/dev/null)"
if [ -n "$LINKED" ]; then
  PASS=$((PASS+1)); say "  PASS  file: 依赖确实产生了树外软链（用例非空跑）"
else
  FAIL=$((FAIL+1)); say "  FAIL  未观察到树外软链，用例可能无效"
fi
# 还原：删掉外部依赖与软链，重新提交，再确认 init 恢复可用。
rm -f "$WT1/node_modules/selftest-external"
cp "$PKG_BAK" "$WT1/package.json"
git -C "$WT1" add -A >/dev/null 2>&1
git -C "$WT1" -c user.email=t@t -c user.name=t commit -qm "test: drop local file dependency" >/dev/null 2>&1
run "移除外部依赖后 init 恢复可用" 0 bash "$WT" init
[ -d "$WT1/node_modules" ] && [ ! -L "$WT1/node_modules" ] && \
  { PASS=$((PASS+1)); say "  PASS  node_modules 是本树独立目录"; } || { FAIL=$((FAIL+1)); say "  FAIL  node_modules 未独立"; }
[ "$(stat -c %h "$WT1/dsh-mobile-app/.dart_tool/package_config.json" 2>/dev/null || echo 0)" -eq 1 ] && \
  { PASS=$((PASS+1)); say "  PASS  .dart_tool package_config inode 独立"; } || { FAIL=$((FAIL+1)); say "  FAIL  .dart_tool 不独立"; }
[ -f "$WT1/dsh-mobile-app/android/gradle/wrapper/gradle-wrapper.jar" ] && \
  { PASS=$((PASS+1)); say "  PASS  Gradle wrapper jar 已补齐"; } || { FAIL=$((FAIL+1)); say "  FAIL  wrapper jar 缺失"; }

section "写入者归属、收尾跨会话与 verify"
run "同身份 verify 通过（合成门禁）" 0 bash "$WT" verify
# 收尾与执行常常不是同一个会话：收尾型操作（verify/deliver/verify-baseline）允许跨会话，
# 但必须留痕（审计 + 任务登记）。写入型操作（init）仍然排他。
run "异身份 verify 允许（收尾可跨会话）" 0 env DSH_SESSION_ID=other-agent bash "$WT" verify
run "跨会话收尾写入审计记录" 0 grep -q "wrapup" "$DSH_WT_STATE/audit.log"
run "跨会话收尾记入任务登记（谁收尾可见）" 0 python3 -c "import json,sys;d=json.load(open('$DSH_WT_STATE/tasks/900.json'));sys.exit(0 if d.get('last_wrapup_by')=='other-agent' and d.get('last_wrapup_op')=='verify' else 1)"
run "未给授权理由被拒" fail bash "$WT" authorize 900 takeover
run "非集成角色不能登记接管授权" fail bash "$WT" authorize 900 takeover "selftest 用户批准"
run "集成角色登记 takeover 意向" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 900 takeover "selftest 用户批准"
# 接管授权必须绑定当时的 HEAD；且只有显式带 DSH_WT_TAKEOVER=1 才生效（下一条用第三方身份证明不泄漏）。
run "接管授权绑定当前 HEAD" 0 python3 -c "import json,subprocess,sys;d=json.load(open('$DSH_WT_STATE/tasks/900.json'));head=subprocess.check_output(['git','-C','$WT1','rev-parse','HEAD']).decode().strip();sys.exit(0 if d.get('authorizations',{}).get('takeover',{}).get('scope_sha')==head else 1)"
run "无接管时写入型操作 init 仍被拒" fail env DSH_SESSION_ID=third-agent bash "$WT" init

section "verify 证据与当前树插件隔离"
export DSH_MOBILE_PLUGIN="$TMP/evil-profile/lib/index.js"
run "verify 覆盖继承的外部插件路径" 0 bash "$WT" verify
REPORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_report"])' "$DSH_WT_STATE/tasks/900.json")"
if [ -f "$REPORT" ] && grep -q 'synthetic-pass' "$REPORT" && grep -Fq "$WT1/lib/index.js" "$REPORT"; then
  PASS=$((PASS+1)); say "  PASS  原子报告记录合成门禁与当前树插件路径"
else FAIL=$((FAIL+1)); say "  FAIL  报告缺失/写错：$REPORT"; fi
# 同 issue/SHA 两个 verify 并发时，task lock 必须串行化并留下完整单份报告。
env DSH_WT_TEST_GATE_SLEEP=0.3 bash "$WT" verify >"$TMP/verify-1.log" 2>&1 & VERIFY_A=$!
env DSH_WT_TEST_GATE_SLEEP=0.3 bash "$WT" verify >"$TMP/verify-2.log" 2>&1 & VERIFY_B=$!
wait "$VERIFY_A"; VERIFY_RC_A=$?; wait "$VERIFY_B"; VERIFY_RC_B=$?
REPORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_report"])' "$DSH_WT_STATE/tasks/900.json")"
[ "$VERIFY_RC_A" -eq 0 ] && [ "$VERIFY_RC_B" -eq 0 ] && [ "$(grep -c '^### synthetic-pass$' "$REPORT")" -eq 1 ] && \
  { PASS=$((PASS+1)); say "  PASS  同 SHA 并发 verify 报告完整且无混写"; } || { FAIL=$((FAIL+1)); say "  FAIL  同 SHA 并发 verify 报告损坏"; }

section "证据结构完整性与真实/合成门禁边界"
# 回归 BLOCKING：截断报告（只剩当前 SHA 行）不得再被当作绿灯交付。
run "当前状态可交付" 0 bash "$WT" deliver
TRUNC_SHA="$(git -C "$WT1" rev-parse HEAD)"
TRUNC_REPORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_report"])' "$DSH_WT_STATE/tasks/900.json")"
cp "$TRUNC_REPORT" "$TMP/report.bak"
printf -- '- 提交：`%s`\n' "$TRUNC_SHA" > "$TRUNC_REPORT"
run "报告被截断后 deliver 必须被拒" fail bash "$WT" deliver
run "报告被截断后 integrate 必须被拒" fail env DSH_WT_ROLE=integrator bash "$WT" integrate 900 777
# 把必需门禁结果伪造成全 PASS 但仍缺结构/或缺项，同样拒绝。
python3 - "$TRUNC_REPORT" "$TRUNC_SHA" <<'PY'
import json,sys
p,sha=sys.argv[1:3]
res={"flutter-analyze":{"status":"pass","kind":"executed"}}
with open(p,"w",encoding="utf-8") as f:
    f.write(f"# 验证报告\n\n- 提交：`{sha}`\n\n<!--GATES {{\"mode\":\"required\",\"results\":{json.dumps(res)}}}-->\n")
PY
run "缺少必需门禁项的报告被拒" fail bash "$WT" deliver
# 伪造"跳过"冒充通过：status=pass 但 kind=skipped 也不得交付。
python3 - "$TRUNC_REPORT" "$TRUNC_SHA" <<'PY'
import json,sys
p,sha=sys.argv[1:3]
names=["flutter-analyze","flutter-test","timeline-contract","account-usage","kotlin-usage-panel"]
res={n:{"status":"pass","kind":"skipped"} for n in names}
with open(p,"w",encoding="utf-8") as f:
    f.write(f"# 验证报告\n\n- 提交：`{sha}`\n\n<!--GATES {{\"mode\":\"required\",\"results\":{json.dumps(res)}}}-->\n")
PY
run "伪造 skipped 冒充通过的报告被拒" fail bash "$WT" deliver
cp "$TMP/report.bak" "$TRUNC_REPORT"
# 本节的提交是为了验证证据绑定；恢复基线状态，让后续"相对基线无提交"的用例成立。
git -C "$WT1" reset --hard -q "$DEVELOP_SHA"
run "恢复基线后相对基线无提交" fail bash "$WT" deliver

section "verify 脏树、原子报告与 deliver"
run "无提交时 deliver 被拒" fail bash "$WT" deliver
echo "selftest" > selftest-file.txt
git add -A >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm "test: selftest commit" >/dev/null 2>&1
CURRENT_SHA="$(git -C "$WT1" rev-parse --short=12 HEAD)"
DELIVERY_SHORT="$(git -C "$WT1" rev-parse --short HEAD)"
run "确认已产生提交" 0 bash -c '[ "$(git -C "$1" rev-parse HEAD)" != "$2" ]' _ "$WT1" "$DEVELOP_SHA"
run "有提交但未验证时 deliver 被拒（必须带证据）" fail bash "$WT" deliver
mv "$DSH_WT_STATE/reports" "$DSH_WT_STATE/reports.saved"
printf 'block report directory creation\\n' >"$DSH_WT_STATE/reports"
run "验证报告目录不可写时 verify fail-closed" fail bash "$WT" verify
VERIFIED="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("last_verified_sha",""))' "$DSH_WT_STATE/tasks/900.json")"
[ "$VERIFIED" != "$(git -C "$WT1" rev-parse HEAD)" ] && { PASS=$((PASS+1)); say "  PASS  报告创建失败未把 HEAD 标记为 verified"; } || { FAIL=$((FAIL+1)); say "  FAIL  报告创建失败仍标记 verified"; }
rm -f "$DSH_WT_STATE/reports"
mv "$DSH_WT_STATE/reports.saved" "$DSH_WT_STATE/reports"
run "干净已提交树 verify 通过" 0 bash "$WT" verify
# BLOCKING 回归：同一 HEAD 先绿灯、再被中断的 verify，绝不能沿用旧绿灯交付。
# 用会 sleep 的合成门禁并在中途杀掉 verify，模拟进程被杀/状态写入失败的窗口。
env DSH_WT_TEST_GATE_SLEEP=5 bash "$WT" verify >"$TMP/interrupted.log" 2>&1 & INTERRUPTED=$!
# 等 verify 真正进入 running 事务再中断，避免机器负载高时启动慢导致误判；最多等 10s。
for _ in $(seq 1 100); do
  STATE_NOW="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("verification_state",""))' "$DSH_WT_STATE/tasks/900.json")"
  [ "$STATE_NOW" = "running" ] && break
  sleep 0.1
done
kill -TERM "$INTERRUPTED" 2>/dev/null || true
wait "$INTERRUPTED" 2>/dev/null || true
STATE_AFTER="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("verification_state",""))' "$DSH_WT_STATE/tasks/900.json")"
[ "$STATE_AFTER" = "running" ] && { PASS=$((PASS+1)); say "  PASS  中断的 verify 停在 running（未完成事务）"; } || { FAIL=$((FAIL+1)); say "  FAIL  中断后状态=$STATE_AFTER，应为 running"; }
run "中断的 verify 不能交付（不继承旧绿灯）" fail bash "$WT" deliver
run "重新完整 verify 后恢复可交付" 0 bash "$WT" verify
run "恢复后 deliver 成功" 0 bash "$WT" deliver
# 摘要目标是目录（而非普通文件）时必须 fail-closed；先清掉上一步已生成的同名摘要。
rm -f "$DSH_WT_STATE/reports/900-delivery-$DELIVERY_SHORT.md"
mkdir "$DSH_WT_STATE/reports/900-delivery-$DELIVERY_SHORT.md"
DELIVERED_AT_BEFORE="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("delivered_at",""))' "$DSH_WT_STATE/tasks/900.json")"
run "摘要目标是目录时 deliver fail-closed" fail bash "$WT" deliver
DELIVERED_AT_AFTER="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("delivered_at",""))' "$DSH_WT_STATE/tasks/900.json")"
[ "$DELIVERED_AT_BEFORE" = "$DELIVERED_AT_AFTER" ] \
  && { PASS=$((PASS+1)); say "  PASS  摘要写失败未改动交付状态"; } || { FAIL=$((FAIL+1)); say "  FAIL  摘要写失败仍更新了交付状态"; }
rmdir "$DSH_WT_STATE/reports/900-delivery-$DELIVERY_SHORT.md"
run "已验证且摘要可写 → deliver 成功" 0 bash "$WT" deliver

# 新 HEAD 未验证时，即使用脏源码跑门禁也必须拒绝；恢复 clean 后 deliver 仍不能继承绿灯。
git commit -q --allow-empty -m "test: unverified head"
echo "uncommitted test edit" >> README.md
run "脏树 verify 在运行门禁前拒绝" fail bash "$WT" verify
git checkout -- README.md
run "撤销脏改动后未验证 HEAD 仍不能 deliver" fail bash "$WT" deliver
run "verify 新 HEAD 后 deliver 可通过" 0 bash "$WT" verify
run "新 HEAD 验证后 deliver 成功" 0 bash "$WT" deliver

# DSH_WT_SKIP_GRADLE 即使显式设置也属于失败，不得把 skip 记成全绿。
run "跳过必需 Gradle 门禁不得 verified" fail env DSH_WT_SKIP_GRADLE=1 bash "$WT" verify
[ "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("last_verified_sha",""))' "$DSH_WT_STATE/tasks/900.json")" != "$(git -C "$WT1" rev-parse HEAD)" ] \
  && { PASS=$((PASS+1)); say "  PASS  Kotlin 门禁跳过未记为 verified"; } || { FAIL=$((FAIL+1)); say "  FAIL  Kotlin 门禁跳过被记为 verified"; }
run "缺 gradlew 门禁不得 verified" fail env DSH_WT_TEST_MISSING_GRADLE=1 bash "$WT" verify
run "缺时间线契约脚本不得 verified" fail env DSH_WT_TEST_MISSING_TIMELINE=1 bash "$WT" verify
run "跳过后重新全绿 verify 并交付" 0 bash "$WT" verify
run "跳过测试后重新交付" 0 bash "$WT" deliver

section "登记任务必须与当前分支绑定"
git switch -q -c feature/wrong-branch
git -c user.email=t@t -c user.name=t commit --allow-empty -qm "test: wrong branch commit"
run "登记树切换到另一 feature 分支后 verify 被拒" fail bash "$WT" verify
run "登记树切换到另一 feature 分支后 deliver 被拒" fail bash "$WT" deliver
git switch -q feature/selftest-one
git branch -D feature/wrong-branch >/dev/null 2>&1

# gradle 已从 exclusive 改为 slots:2（见 worktree.sh 并发限额注释），因此：
#  - 外部持有 legacy exclusive 仍必须挡住 flutter 的 shared；
#  - 外部持有 shared 只表示"某 flutter-test 在跑"，不再挡住 gradle 槽位，
#    这正是本次要放开的并发（gradle 与 flutter-test 可叠加）。
section "真实多进程槽位上限与 gradle/flutter 叠加"
LOCK="$DSH_WT_STATE/locks"
mkdir -p "$LOCK"
run "无外部占用时合成门禁无死锁" 0 bash "$WT" verify
exec 9>"$LOCK/gradle-build.lock"; flock -x -n 9
run "外部 exclusive 阻止 flutter shared 门禁" fail env DSH_WT_SLOT_TIMEOUT=2 bash "$WT" verify
exec 9>&-
exec 8>"$LOCK/gradle-build.lock"; flock -s -n 8
run "外部 shared（有 flutter-test 在跑）不阻止 gradle 槽位门禁" 0 env DSH_WT_SLOT_TIMEOUT=2 bash "$WT" verify
exec 8>&-
# gradle 槽位本身仍需限流：占满 2 个槽后，第三个 gradle 门禁必须等待超时。
exec 8>"$LOCK/gradle-build.1.lock"; flock -x -n 8
exec 9>"$LOCK/gradle-build.2.lock"; flock -x -n 9
run "两个 gradle 槽位占满时 gradle 门禁等锁超时" fail env DSH_WT_SLOT_TIMEOUT=2 bash "$WT" verify
exec 8>&- 9>&-
TIMEOUT_MARKER="$TMP/timeout-injection-ran"
run "并发锁 timeout 环境值拒绝表达式注入" fail env DSH_WT_SLOT_TIMEOUT="\$(touch $TIMEOUT_MARKER)" bash "$WT" verify
[ ! -e "$TIMEOUT_MARKER" ] && { PASS=$((PASS+1)); say "  PASS  非数字 timeout 未执行命令替换"; } || { FAIL=$((FAIL+1)); say "  FAIL  timeout 值执行了命令"; }

# Flutter 全量槽位 = 5（2026-11 由 2 提高，理由见 worktree.sh 并发限额注释）。
# 判据：前 5 个 verify 能同时进入 synthetic-flutter；第 6 个必须等到有槽位释放。
# marker 是门禁命令真实开始时才创建的。
cd "$CLONE"
IDX=910
for n in a b c d e f; do
  run "创建并发测试树 $n" 0 bash "$WT" create "$IDX" "slot-$n"
  IDX=$((IDX+1))
done
A5="$DSH_WT_ROOT/issue-910-slot-a"; B5="$DSH_WT_ROOT/issue-911-slot-b"; C5="$DSH_WT_ROOT/issue-912-slot-c"
D5="$DSH_WT_ROOT/issue-913-slot-d"; E5="$DSH_WT_ROOT/issue-914-slot-e"; F5="$DSH_WT_ROOT/issue-915-slot-f"
PIDS=()
LETTERS=(a b c d e)
IDX=910
for n in "${LETTERS[@]}"; do
  (cd "$DSH_WT_ROOT/issue-$IDX-slot-$n" && env DSH_WT_TEST_GATE_SLEEP=2 DSH_WT_TEST_GATE_MARKER="$TMP/$n.started" bash "$WT" verify >"$TMP/$n.log" 2>&1) &
  PIDS+=($!)
  IDX=$((IDX+1))
done
FIVE=0
for _ in $(seq 1 200); do
  held=0
  for i in 1 2 3 4 5; do slot_is_locked "$LOCK/flutter-test.$i.lock" && held=$((held+1)); done
  [ "$held" -ge 5 ] && { FIVE=1; break; }
  sleep 0.05
done
[ "$FIVE" -eq 1 ] && { PASS=$((PASS+1)); say "  PASS  五个 verify 进程同时占用五个 Flutter slots"; } || { FAIL=$((FAIL+1)); say "  FAIL  未观察到五个并发 slot 持有者"; }
(cd "$F5" && env DSH_WT_SLOT_TIMEOUT=10 DSH_WT_TEST_GATE_MARKER="$TMP/f.started" bash "$WT" verify >"$TMP/f.log" 2>&1) & PF=$!
sleep 0.3
[ ! -e "$TMP/f.started" ] && { PASS=$((PASS+1)); say "  PASS  第六个 Flutter 门禁在五槽占满时未启动"; } || { FAIL=$((FAIL+1)); say "  FAIL  第六个 Flutter 门禁越过 slots:5 上限"; }
ALLRC=0
for pid in "${PIDS[@]}"; do wait "$pid" || ALLRC=1; done
wait "$PF" || ALLRC=1
[ "$ALLRC" -eq 0 ] \
  && { PASS=$((PASS+1)); say "  PASS  五个并发 verify 全部通过"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  并发 verify 有失败"; cat "$TMP"/[a-e].log "$TMP/f.log"; }
run "从未 deliver 的任务禁止 integrate" fail env DSH_WT_ROLE=integrator bash "$WT" integrate 910

section "基线例外必须有同 SHA、同门禁的基线实测报告"
cd "$WT1"
# 回归 BLOCKING：跳过必需门禁不能靠"基线里同名门禁也失败"拿到例外。
# 合成门禁模式下不存在 kotlin-usage-panel 这个必需门禁，因此本节统一用真实的必需门禁名
# 直接构造报告，验证"跳过/缺失不能开例外"的规则本身（与门禁是否真跑无关）。
SKIP_SHA="$(git -C "$WT1" rev-parse HEAD)"
SUF="$TMP/skip-reports"; mkdir -p "$SUF"
SKIP_CURRENT="$SUF/current.md"; SKIP_BASELINE="$SUF/baseline.md"
make_report() { # <路径> <sha> <kotlin-kind>
  python3 - "$1" "$2" "$3" <<'PY'
import json,sys
p,sha,kind=sys.argv[1:4]
names=["flutter-analyze","flutter-test","timeline-contract","account-usage","node-tests"]
res={n:{"status":"pass","kind":"executed"} for n in names}
res["kotlin-usage-panel"]={"status":"fail","kind":kind}
with open(p,"w",encoding="utf-8") as f:
    f.write(f"# 验证报告\n\n- 提交：`{sha}`\n\n<!--GATES {{\"version\":2,\"issue\":\"900\",\"commit\":\"{sha}\",\"mode\":\"required\",\"results\":{json.dumps(res)}}}-->\n")
PY
}
make_report "$SKIP_CURRENT" "$SKIP_SHA" skipped
make_report "$SKIP_BASELINE" "$DEVELOP_SHA" executed
python3 - "$DSH_WT_STATE/tasks/900.json" "$SKIP_CURRENT" "$SKIP_BASELINE" "$DEVELOP_SHA" <<'PY'
import json,sys
p,cur,base,bsha=sys.argv[1:5]
with open(p,encoding="utf-8") as f: d=json.load(f)
d["verification_state"]="failed"; d["status"]="verify-failed"
d["last_failed_sha"]=d.get("last_failed_sha") or ""
d["last_report"]=cur; d["last_report_version"]=2; d["last_failed_gates"]="kotlin-usage-panel"
d.pop("last_verified_sha",None)
d["baseline_verification_state"]="complete"; d["baseline_attempt_sha"]=bsha
d["last_baseline_report"]=base; d["last_baseline_report_version"]=2; d["last_baseline_sha"]=bsha; d["last_baseline_failed_gates"]="kotlin-usage-panel"
with open(p,"w",encoding="utf-8") as f: json.dump(d,f,ensure_ascii=False,indent=2)
PY
SKIP_SHA="$(git -C "$WT1" rev-parse HEAD)"
python3 - "$DSH_WT_STATE/tasks/900.json" "$SKIP_SHA" <<'PY'
import json,sys
p,sha=sys.argv[1:3]
with open(p,encoding="utf-8") as f: d=json.load(f)
d["last_failed_sha"]=sha; d["verification_attempt_sha"]=sha
with open(p,"w",encoding="utf-8") as f: json.dump(d,f,ensure_ascii=False,indent=2)
PY
run "当前失败为 skipped 时不得开例外" fail env DSH_WT_ROLE=integrator bash "$WT" authorize-exception 900 "$SKIP_SHA" "kotlin-usage-panel" "$SKIP_BASELINE" "跳过不能开例外"
make_report "$SKIP_CURRENT" "$SKIP_SHA" executed
run "双方均为 executed 时可开例外（规则本身可用）" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize-exception 900 "$SKIP_SHA" "kotlin-usage-panel" "$SKIP_BASELINE" "基线同因失败"
run "恢复真实验证状态" 0 bash "$WT" verify
# 造失败提交；先证明“只填写理由”不足以获批。
touch .selftest-fail-gate
git add -A >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm "test: introduce failing gate" >/dev/null 2>&1
run "引入失败门禁后 verify 失败" fail bash "$WT" verify
FAILED_SHA="$(git -C "$WT1" rev-parse HEAD)"
run "失败后不登记 verified SHA" 0 python3 -c 'import json,sys; assert json.load(open(sys.argv[1])).get("last_verified_sha","") != sys.argv[2]' "$DSH_WT_STATE/tasks/900.json" "$FAILED_SHA"
run "未批准例外时 deliver 被拒" fail bash "$WT" deliver
run "无基线报告的例外被拒" fail env DSH_WT_ROLE=integrator bash "$WT" authorize-exception 900 "$FAILED_SHA" "synthetic-fail" "$TMP/missing-report.md" "只是新造的失败"
run "复跑登记基线并保存证据" 0 env DSH_WT_TEST_BASELINE_FAIL_GATE=synthetic-fail bash "$WT" verify-baseline 900
BASELINE_REPORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_baseline_report"])' "$DSH_WT_STATE/tasks/900.json")"
run "基线门禁名不匹配的例外被拒" fail env DSH_WT_ROLE=integrator bash "$WT" authorize-exception 900 "$FAILED_SHA" "wrong-gate" "$BASELINE_REPORT" "用户确认" 
run "例外提交 SHA 不匹配时被拒" fail env DSH_WT_ROLE=integrator bash "$WT" authorize-exception 900 "0000000000000000000000000000000000000000" "synthetic-fail" "$BASELINE_REPORT" "用户确认"
run "缺少集成审批角色时不能登记例外" fail bash "$WT" authorize-exception 900 "$FAILED_SHA" "synthetic-fail" "$BASELINE_REPORT" "用户确认"
run "基线实测匹配后登记例外" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize-exception 900 "$FAILED_SHA" "synthetic-fail" "$BASELINE_REPORT" "用户明确批准该基线例外"
run "有证据且已批准例外后可交付" 0 bash "$WT" deliver
run "交付摘要包含基线证据" 0 bash -c 'grep -q "以已批准基线例外交付" "$1"/900-delivery-*.md' _ "$DSH_WT_STATE/reports"
OLD_BASELINE_REPORT="$BASELINE_REPORT"
run "复跑已转绿基线更新最新证据" 0 bash "$WT" verify-baseline 900
NEW_BASELINE_REPORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_baseline_report"])' "$DSH_WT_STATE/tasks/900.json")"
[ "$NEW_BASELINE_REPORT" != "$OLD_BASELINE_REPORT" ] && { PASS=$((PASS+1)); say "  PASS  每次 baseline 测量使用不可变报告路径"; } || { FAIL=$((FAIL+1)); say "  FAIL  baseline 报告路径被覆盖"; }
run "新基线报告转绿时旧例外失效" fail bash "$WT" deliver
git rm -q .selftest-fail-gate >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm "test: restore green gate" >/dev/null 2>&1
run "移除失败后重跑 verify 恢复全绿" 0 bash "$WT" verify
run "恢复后提交无例外也能交付" 0 bash "$WT" deliver

section "脏树守卫"
echo "dirty" >> README.md
run "脏树 deliver 被拒" fail bash "$WT" deliver
run "脏树 integrator 合并被拒" fail env DSH_WT_ROLE=integrator bash "$WT" integrate 900 777
git checkout -- README.md

section "禁带文件泄漏检查"
mkdir -p docs/adr && echo "secret" > docs/adr/9999-leak.md
git add -A >/dev/null 2>&1 && git -c user.email=t@t -c user.name=t commit -qm "docs: leak"
run "提交里含 docs/adr 时 deliver 被拒" fail bash "$WT" deliver
git rm -q docs/adr/9999-leak.md && git -c user.email=t@t -c user.name=t commit -qm "revert: leak"

section "PR 合入 develop 后才 integrate；本地只快进到远端 develop"
cd "$WT1"
run "integrate 必须提供 PR 编号" fail env DSH_WT_ROLE=integrator bash "$WT" integrate 900
run "修复后的分支提交重新 verify" 0 bash "$WT" verify
run "deliver 更新到当前 SHA" 0 bash "$WT" deliver
DELIVERED_SHA="$(git -C "$WT1" rev-parse HEAD)"
cd "$CLONE"
run "非集成角色 integrate 被拒" fail bash "$WT" integrate 900 777
run "集成角色但无授权被拒" fail env DSH_WT_ROLE=integrator bash "$WT" integrate 900 777
run "登记 integrate 授权" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 900 integrate "用户批准同步已合并 PR"
cd "$WT1"
git -c user.email=t@t -c user.name=t commit --allow-empty -qm "test: advance after authorization"
cd "$CLONE"
run "授权后分支 SHA 变化不能 integrate" fail env DSH_WT_ROLE=integrator DSH_WT_TEST_MERGED_PR="777:$DELIVERED_SHA:feature/selftest-one:develop:$DELIVERED_SHA" bash "$WT" integrate 900 777
cd "$WT1"
run "新 SHA verify/deliver" 0 bash "$WT" verify
run "新 SHA deliver" 0 bash "$WT" deliver
DELIVERED_SHA="$(git -C "$WT1" rev-parse HEAD)"
cd "$CLONE"
run "旧 SHA 授权不能用于新 SHA" fail env DSH_WT_ROLE=integrator DSH_WT_TEST_MERGED_PR="777:$DELIVERED_SHA:feature/selftest-one:develop:$DELIVERED_SHA" bash "$WT" integrate 900 777
run "为新 SHA 登记 integrate 授权" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 900 integrate "用户批准最新交付 SHA"
run "PR base 不是 develop 时拒绝 integrate" fail env DSH_WT_ROLE=integrator DSH_WT_TEST_MERGED_PR="777:$DELIVERED_SHA:feature/selftest-one:main:$DELIVERED_SHA" bash "$WT" integrate 900 777

# 模拟 GitHub PR merge commit：远端 develop 前进，本地 develop 保持旧 tip，integrate 必须只做 fast-forward。
PR_BASE_SHA="$(git -C "$CLONE" rev-parse develop)"
git -C "$CLONE" merge --no-ff --no-edit feature/selftest-one >/dev/null
git -C "$CLONE" push --quiet --force "$GITHUB_BARE" develop:refs/heads/develop
PR_MERGE_SHA="$(git -C "$CLONE" rev-parse HEAD)"
git -C "$CLONE" reset --hard --quiet "$PR_BASE_SHA"
git -C "$CLONE" fetch --quiet github develop
PR_FAKE="777:$DELIVERED_SHA:feature/selftest-one:develop:$PR_MERGE_SHA"
run "集成执行者核验已合入 PR、快进 develop 并跑门禁" 0 env DSH_WT_ROLE=integrator DSH_WT_TEST_MERGED_PR="$PR_FAKE" bash "$WT" integrate 900 777
run "develop 已含 PR merge commit 与交付分支" 0 bash -c 'git -C "$1" merge-base --is-ancestor "$2" develop && git -C "$1" merge-base --is-ancestor feature/selftest-one develop' _ "$CLONE" "$PR_MERGE_SHA"
DEVELOP_SHA="$(git -C "$CLONE" rev-parse develop)"

section "cleanup 要求已合并且 head SHA 匹配的 PR"
run "无授权 cleanup 被拒" fail env DSH_WT_ROLE=integrator bash "$WT" cleanup 900 777
run "登记 cleanup 授权" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 900 cleanup "用户批准清理已合并 PR"
run "PR head SHA 不匹配时不删工作树" fail env DSH_WT_ROLE=integrator DSH_WT_TEST_MERGED_PR="777:wrong-sha:feature/selftest-one:develop:$PR_MERGE_SHA" bash "$WT" cleanup 900 777
[ -d "$WT1" ] && { PASS=$((PASS+1)); say "  PASS  PR 证据不匹配时工作树保留"; } || { FAIL=$((FAIL+1)); say "  FAIL  PR 不匹配却删除工作树"; }
# 交付后分支若再前进，旧 delivered_sha/PR 证据不覆盖新提交；必须重新验证并走新 PR。
git -C "$WT1" commit --allow-empty -qm "test: drift after delivery"
DRIFT_SHA="$(git -C "$WT1" rev-parse HEAD)"
run "漂移且上游未包含时拒绝登记 cleanup 授权" fail env DSH_WT_ROLE=integrator bash "$WT" authorize 900 cleanup "试图把授权绑到漂移 SHA"
run "交付后分支前进但上游未包含 → 拒绝清理" fail env DSH_WT_ROLE=integrator DSH_WT_TEST_MERGED_PR="777:$DRIFT_SHA:feature/selftest-one:develop:$DRIFT_SHA" bash "$WT" cleanup 900 777
[ -d "$WT1" ] && { PASS=$((PASS+1)); say "  PASS  上游未包含时工作树保留"; } || { FAIL=$((FAIL+1)); say "  FAIL  上游未包含却删除工作树"; }
git -C "$WT1" reset --hard --quiet "$DELIVERED_SHA"
run "核验合并 PR 后 cleanup 成功" 0 env DSH_WT_ROLE=integrator DSH_WT_TEST_MERGED_PR="$PR_FAKE" bash "$WT" cleanup 900 777
[ -d "$WT1" ] && { FAIL=$((FAIL+1)); say "  FAIL  工作树仍在"; } || { PASS=$((PASS+1)); say "  PASS  工作树已移除"; }
if git -C "$CLONE" show-ref --verify --quiet refs/heads/feature/selftest-one; then
  PASS=$((PASS+1)); say "  PASS  未授权 branch-delete 时保留本地分支"
else
  FAIL=$((FAIL+1)); say "  FAIL  未授权时分支被删除"
fi

section "upstream-main PR merge 更新 main 镜像但不改 develop"
cd "$WT_UPSTREAM"
printf 'upstream contribution\n' > upstream-contribution.txt
git add upstream-contribution.txt >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm "feat: upstream contribution fixture"
# issue #58：上游 main 前进后 rebase，upstream-main 任务的基线必须能刷新到 github/main（不是 develop）。
cd "$CLONE"
git checkout --quiet -b advance-github-main main
mkdir -p docs/agents
printf 'upstream doc advance\n' >> docs/agents/issue-tracker.md
git add -A >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm "docs: upstream main advance fixture"
ADV_MAIN="$(git rev-parse HEAD)"
git push --quiet --force "$GITHUB_BARE" advance-github-main:refs/heads/main
git checkout --quiet develop
git branch -D advance-github-main >/dev/null 2>&1
git fetch --quiet github main
cd "$WT_UPSTREAM"
git -c user.email=t@t -c user.name=t rebase --quiet github/main
run_fail_with "upstream 任务未授权 refresh-baseline 被拒（fail-closed）" "授权" bash "$WT" refresh-baseline 904
run "登记 upstream refresh-baseline 授权（绑定 rebase 后 HEAD）" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 904 refresh-baseline "用户批准 rebase 后刷新上游基线"
run_fail_with "upstream 任务拒绝 develop 上的提交作为新基线" "github/main" bash "$WT" refresh-baseline 904 "$(git -C "$CLONE" rev-parse develop)"
run "upstream 刷新基线到前进后的 github/main" 0 bash "$WT" refresh-baseline 904
run "upstream 基线已前进且旧证据清空" 0 python3 - "$DSH_WT_STATE/tasks/904.json" "$ADV_MAIN" <<'PY'
import json,sys
p,new=sys.argv[1:3]
d=json.load(open(p))
assert d.get("baseline")==new, ("baseline",d.get("baseline"),new)
assert d.get("baseline_ref")=="main", d.get("baseline_ref")
assert d.get("baseline_updated_by")=="selftest-writer", d.get("baseline_updated_by")
hist=d.get("baseline_history") or []
assert hist and hist[-1].get("baseline")!=new and hist[-1].get("new_baseline")==new, hist
for key in ("verification_state","last_verified_sha","last_report","delivered_sha","delivered_at"):
    assert key not in d, key
assert d.get("authorizations",{}).get("refresh-baseline",{}).get("used_at"), "授权未标记已使用"
PY
run_fail_with "upstream 刷新后未重新 verify 时 deliver 被拒" "验证报告" bash "$WT" deliver
run "upstream 刷新后重新 verify" 0 bash "$WT" verify
run "upstream 刷新后 deliver 按新基线通过" 0 bash "$WT" deliver
run "upstream 交付摘要记录新基线" 0 bash -c 'grep -q "$2" "$1"/904-delivery-*.md' _ "$DSH_WT_STATE/reports" "$ADV_MAIN"
UPSTREAM_DELIVERED_SHA="$(git rev-parse HEAD)"
cd "$CLONE"
UPSTREAM_DEVELOP_BEFORE="$(git rev-parse develop)"
run "授权 upstream-main integrate" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 904 integrate "用户批准核验 upstream main PR"
UPSTREAM_MAIN_BASE="$ADV_MAIN"
git checkout --quiet -b simulate-upstream-pr "$UPSTREAM_MAIN_BASE"
git merge --no-ff --no-edit upstream/upstream-probe >/dev/null
git push --quiet --force "$GITHUB_BARE" simulate-upstream-pr:refs/heads/main
UPSTREAM_PR_MERGE_SHA="$(git rev-parse HEAD)"
git checkout --quiet develop
git branch -D simulate-upstream-pr >/dev/null 2>&1
git fetch --quiet github main
UPSTREAM_PR_FAKE="904:$UPSTREAM_DELIVERED_SHA:upstream/upstream-probe:main:$UPSTREAM_PR_MERGE_SHA"

# ── 上游 PR base=develop 的严格拒绝路径（先于 base=main 正向用例；不改变任务/镜像）──
UPSTREAM_MAIN_BEFORE="$(git rev-parse main)"
# 构造一个「改基到上游 develop 合并、但还没随 release 进 main」的 merge commit（与 main 上的
# 同一 PR 合并不是同一个 commit）。
git checkout --quiet -b simulate-upstream-develop-pr "$UPSTREAM_MAIN_BASE"
git merge --no-ff --no-edit -m "simulate: PR merged into upstream develop (not in main)" upstream/upstream-probe >/dev/null
NOT_IN_MAIN_MERGE="$(git rev-parse HEAD)"
git checkout --quiet develop
git branch -D simulate-upstream-develop-pr >/dev/null 2>&1
PR_JSON_DEV_NOT_IN_MAIN="$(pr_payload_json 904 "$UPSTREAM_DELIVERED_SHA" upstream/upstream-probe develop "$NOT_IN_MAIN_MERGE")"
run_fail_with "upstream-main：base=develop 但 merge 尚未进入 main 时拒绝 integrate" "不在 github/main" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_DEV_NOT_IN_MAIN" bash "$WT" integrate 904 904
[ "$(git rev-parse main)" = "$UPSTREAM_MAIN_BEFORE" ] \
  && { PASS=$((PASS+1)); say "  PASS  merge 未进 main 被拒后本地 main 未变"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  merge 未进 main 被拒却改动了 main"; }
[ "$(git rev-parse develop)" = "$UPSTREAM_DEVELOP_BEFORE" ] \
  && { PASS=$((PASS+1)); say "  PASS  merge 未进 main 被拒后 develop 未变"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  merge 未进 main 被拒却改动了 develop"; }
[ -d "$WT_UPSTREAM" ] \
  && { PASS=$((PASS+1)); say "  PASS  merge 未进 main 被拒后工作树保留"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  merge 未进 main 被拒却删除工作树"; }
run "merge 未进 main 被拒后任务仍是 delivered 且无集成记录" 0 python3 - "$DSH_WT_STATE/tasks/904.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
assert d.get("status")=="delivered", d.get("status")
for k in ("integrated_sha","integrated_pr","pr_merge_sha","integrated_at"):
    assert not d.get(k), (k,d.get(k))
PY

# 其余严格校验负例：payload 除目标字段外均合法，且 merge commit 已在 github/main；
# 任何一项校验缺失都会让该负例错误通过并污染任务/镜像。
PR_JSON_UNMERGED="$(pr_payload_json 904 "$UPSTREAM_DELIVERED_SHA" upstream/upstream-probe develop "$UPSTREAM_PR_MERGE_SHA" open -)"
PR_JSON_WRONG_SHA="$(pr_payload_json 904 "0000000000000000000000000000000000000000" upstream/upstream-probe develop "$UPSTREAM_PR_MERGE_SHA")"
PR_JSON_WRONG_HEAD_REF="$(pr_payload_json 904 "$UPSTREAM_DELIVERED_SHA" upstream/other-probe develop "$UPSTREAM_PR_MERGE_SHA")"
PR_JSON_WRONG_HEAD_REPO="$(pr_payload_json 904 "$UPSTREAM_DELIVERED_SHA" upstream/upstream-probe develop "$UPSTREAM_PR_MERGE_SHA" closed "2026-12-23T00:00:00Z" attacker/dsh-mobile-remote)"
PR_JSON_WRONG_BASE_REPO="$(pr_payload_json 904 "$UPSTREAM_DELIVERED_SHA" upstream/upstream-probe develop "$UPSTREAM_PR_MERGE_SHA" closed "2026-12-23T00:00:00Z" marktrue-ahu/dsh-mobile-remote attacker/dsh-mobile-remote)"
PR_JSON_OTHER_BASE="$(pr_payload_json 904 "$UPSTREAM_DELIVERED_SHA" upstream/upstream-probe release/next "$UPSTREAM_PR_MERGE_SHA")"
run_fail_with "upstream-main：未合并（open）PR 被拒" "未合入 201222-L/dsh-mobile-remote:main/develop" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_UNMERGED" bash "$WT" integrate 904 904
run_fail_with "upstream-main：错误 head SHA 被拒" "未合入 201222-L/dsh-mobile-remote:main/develop" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_WRONG_SHA" bash "$WT" integrate 904 904
run_fail_with "upstream-main：错误 head 分支被拒" "未合入 201222-L/dsh-mobile-remote:main/develop" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_WRONG_HEAD_REF" bash "$WT" integrate 904 904
run_fail_with "upstream-main：错误 head 仓库被拒" "未合入 201222-L/dsh-mobile-remote:main/develop" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_WRONG_HEAD_REPO" bash "$WT" integrate 904 904
run_fail_with "upstream-main：错误 base 仓库被拒" "未合入 201222-L/dsh-mobile-remote:main/develop" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_WRONG_BASE_REPO" bash "$WT" integrate 904 904
run_fail_with "upstream-main：其它 base（非 main/develop）被拒" "未合入 201222-L/dsh-mobile-remote:main/develop" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_OTHER_BASE" bash "$WT" integrate 904 904
run "全部严格校验负例后任务/镜像/工作树保持不变" 0 bash -c '
  set -e
  test "$(git -C "$1" rev-parse main)" = "$2"
  test "$(git -C "$1" rev-parse develop)" = "$3"
  test -d "$4"
  python3 - "$5" <<"PY"
import json,sys
d=json.load(open(sys.argv[1]))
assert d.get("status")=="delivered", d.get("status")
for k in ("integrated_sha","integrated_pr","pr_merge_sha","integrated_at"):
    assert not d.get(k), (k,d.get(k))
PY
' _ "$CLONE" "$UPSTREAM_MAIN_BEFORE" "$UPSTREAM_DEVELOP_BEFORE" "$WT_UPSTREAM" "$DSH_WT_STATE/tasks/904.json"

# cleanup 也要复验：base=develop 的 merge 尚未进入 main 时拒绝且不改变任务/工作树。
# cleanup 只接受已集成任务，故先以夹具方式准备「已集成、记录的 pr_merge_sha 未进 main」
# 的任务状态（真实集成会写这些字段），再走真实 cleanup 路径；最后恢复任务快照。
cp "$DSH_WT_STATE/tasks/904.json" "$TMP/904-before-cleanup-negative.json"
python3 - "$DSH_WT_STATE/tasks/904.json" "$NOT_IN_MAIN_MERGE" "$UPSTREAM_MAIN_BEFORE" <<'PY'
import json,sys
p,merge,sha=sys.argv[1:4]
d=json.load(open(p))
d.update({"status":"integrated","integrated_pr":"904","pr_merge_sha":merge,
          "integrated_sha":sha,"integrated_at":"2026-12-23 00:00:00"})
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PY
run "为 cleanup 负例登记 cleanup 授权" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 904 cleanup "验证 merge 未进 main 时 cleanup 拒绝"
run_fail_with "upstream-main：base=develop 的 merge 未进 main 时 cleanup 被拒" "不在 github/main" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_DEV_NOT_IN_MAIN" bash "$WT" cleanup 904 904
run "cleanup 被拒后任务/工作树/main 不变" 0 python3 - "$DSH_WT_STATE/tasks/904.json" "$WT_UPSTREAM" <<'PY'
import json,os,sys
d=json.load(open(sys.argv[1]))
assert d.get("status")=="integrated", d.get("status")
assert d.get("pr_merge_sha"), d.get("pr_merge_sha")
assert not d.get("cleaned_at"), d.get("cleaned_at")
assert not d.get("cleanup_pr"), d.get("cleanup_pr")
assert os.path.isdir(sys.argv[2]), "worktree removed"
PY
[ "$(git rev-parse main)" = "$UPSTREAM_MAIN_BEFORE" ] \
  && { PASS=$((PASS+1)); say "  PASS  cleanup 被拒后本地 main 未变"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  cleanup 被拒却改动了 main"; }
cp "$TMP/904-before-cleanup-negative.json" "$DSH_WT_STATE/tasks/904.json"

run "upstream-main PR merge 后只快进本地 main" 0 env DSH_WT_ROLE=integrator DSH_WT_TEST_MERGED_PR="$UPSTREAM_PR_FAKE" bash "$WT" integrate 904 904
[ "$(git rev-parse main)" = "$UPSTREAM_PR_MERGE_SHA" ] \
  && { PASS=$((PASS+1)); say "  PASS  本地 main mirror 已快进到 PR merge"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  本地 main mirror 未到 PR merge"; }
[ "$(git rev-parse develop)" = "$UPSTREAM_DEVELOP_BEFORE" ] \
  && { PASS=$((PASS+1)); say "  PASS  upstream-main integrate 未改动 develop"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  upstream-main integrate 改动了 develop"; }
run "授权 upstream-main cleanup" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 904 cleanup "用户批准清理已合入上游的工作树"
PR_JSON_UPSTREAM_WRONG_HEAD_REPO="$(pr_payload_json 904 "$UPSTREAM_DELIVERED_SHA" upstream/upstream-probe main "$UPSTREAM_PR_MERGE_SHA" closed "2026-12-23T00:00:00Z" attacker/dsh-mobile-remote)"
run_fail_with "upstream-main cleanup：错误 head 仓库被拒且保留工作树" "未合入 201222-L/dsh-mobile-remote:main/develop" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_UPSTREAM_WRONG_HEAD_REPO" bash "$WT" cleanup 904 904
run "upstream-main cleanup 被拒后任务仍 integrated 且工作树保留" 0 python3 - "$DSH_WT_STATE/tasks/904.json" "$WT_UPSTREAM" <<'PY'
import json,os,sys
d=json.load(open(sys.argv[1]))
assert d.get("status")=="integrated", d.get("status")
assert d.get("integrated_pr")=="904", d.get("integrated_pr")
assert not d.get("cleaned_at"), d.get("cleaned_at")
assert os.path.isdir(sys.argv[2]), "worktree removed"
PY
run "核验 upstream-main PR 后 cleanup 成功" 0 env DSH_WT_ROLE=integrator DSH_WT_TEST_MERGED_PR="$UPSTREAM_PR_FAKE" bash "$WT" cleanup 904 904
[ -d "$WT_UPSTREAM" ] && { FAIL=$((FAIL+1)); say "  FAIL  upstream 工作树仍在"; } || { PASS=$((PASS+1)); say "  PASS  upstream 工作树已清理"; }

section "upstream-main PR base=develop 且 merge 已随 release 进入 main → 通过"
cd "$WT_UPSTREAM_DEV"
printf 'upstream dev contribution\n' > upstream-dev-contribution.txt
git add upstream-dev-contribution.txt >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm "feat: upstream contribution fixture (base=develop flow)"
git -c user.email=t@t -c user.name=t rebase --quiet github/main
run "登记 909 refresh-baseline 授权" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 909 refresh-baseline "用户批准 rebase 后刷新上游基线"
run "909 刷新基线到当前 github/main" 0 bash "$WT" refresh-baseline 909
run "909 verify" 0 bash "$WT" verify
run "909 deliver" 0 bash "$WT" deliver
UPSTREAM_DEV_DELIVERED_SHA="$(git rev-parse HEAD)"
cd "$CLONE"
run "授权 909 integrate" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 909 integrate "用户批准核验 base=develop 的上游 main PR"
UPSTREAM_DEV_DEVELOP_BEFORE="$(git rev-parse develop)"
UPSTREAM_MAIN_BEFORE_909="$(git rev-parse main)"
# 模拟上游 develop 分支的 PR 合并：以不包含 909 分支的旧 main 为 develop base，
# 合并 909 分支得到 PR merge commit；再把这棵 develop 经 release merge 进 main。
git checkout --quiet -b simulate-dev-merge "$UPSTREAM_MAIN_BASE"
git merge --no-ff --no-edit -m "simulate: PR merged into upstream develop (released)" upstream/dev-probe >/dev/null
UPSTREAM_DEV_PR_MERGE="$(git rev-parse HEAD)"
git checkout --quiet -b simulate-dev-release main
git merge --no-ff --no-edit -m "release: merge upstream develop into main" simulate-dev-merge >/dev/null
UPSTREAM_DEV_RELEASE="$(git rev-parse HEAD)"
git checkout --quiet develop
PR_JSON_DEV_RELEASED="$(pr_payload_json 909 "$UPSTREAM_DEV_DELIVERED_SHA" upstream/dev-probe develop "$UPSTREAM_DEV_PR_MERGE")"
run_fail_with "909：base=develop 但 release 尚未进 main 时 integrate 被拒" "不在 github/main" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_DEV_RELEASED" bash "$WT" integrate 909 909
[ "$(git rev-parse main)" = "$UPSTREAM_MAIN_BEFORE_909" ] \
  && { PASS=$((PASS+1)); say "  PASS  909 负例被拒后本地 main 未变"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  909 负例被拒却改动了 main"; }
[ "$(git rev-parse develop)" = "$UPSTREAM_DEV_DEVELOP_BEFORE" ] \
  && { PASS=$((PASS+1)); say "  PASS  909 负例被拒后 develop 未变"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  909 负例被拒却改动了 develop"; }
[ -d "$WT_UPSTREAM_DEV" ] \
  && { PASS=$((PASS+1)); say "  PASS  909 负例被拒后工作树保留"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  909 负例被拒却删除工作树"; }
# cleanup 复验：准备「已集成、记录的 merge 尚未进 main」的任务状态后走真实 cleanup。
cp "$DSH_WT_STATE/tasks/909.json" "$TMP/909-before-cleanup-negative.json"
python3 - "$DSH_WT_STATE/tasks/909.json" "$UPSTREAM_DEV_PR_MERGE" "$UPSTREAM_MAIN_BEFORE_909" <<'PY'
import json,sys
p,merge,sha=sys.argv[1:4]
d=json.load(open(p))
d.update({"status":"integrated","integrated_pr":"909","pr_merge_sha":merge,
          "integrated_sha":sha,"integrated_at":"2026-12-23 00:00:00"})
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PY
run "为 909 cleanup 负例登记 cleanup 授权" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 909 cleanup "验证 base=develop 未进 main 时 cleanup 拒绝"
run_fail_with "909：base=develop 的 merge 未进 main 时 cleanup 被拒" "不在 github/main" \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_DEV_RELEASED" bash "$WT" cleanup 909 909
run "909 cleanup 被拒后任务/工作树不变" 0 python3 - "$DSH_WT_STATE/tasks/909.json" "$WT_UPSTREAM_DEV" <<'PY'
import json,os,sys
d=json.load(open(sys.argv[1]))
assert d.get("status")=="integrated", d.get("status")
assert not d.get("cleaned_at"), d.get("cleaned_at")
assert os.path.isdir(sys.argv[2]), "worktree removed"
PY
cp "$TMP/909-before-cleanup-negative.json" "$DSH_WT_STATE/tasks/909.json"
# 现在 release 进入 github/main；本地 main 保持旧 tip，integrate 负责快进 main 镜像。
git push --quiet --force "$GITHUB_BARE" simulate-dev-release:refs/heads/main
git fetch --quiet github main
git branch -D simulate-dev-merge simulate-dev-release >/dev/null 2>&1
run "909：base=develop 且 merge 已随 release 进入 main → integrate 通过" 0 \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_DEV_RELEASED" bash "$WT" integrate 909 909
[ "$(git rev-parse main)" = "$UPSTREAM_DEV_RELEASE" ] \
  && { PASS=$((PASS+1)); say "  PASS  base=develop merge 后本地 main mirror 快进到 release"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  base=develop integrate 未把 main mirror 快进到 release"; }
[ "$(git merge-base --is-ancestor "$UPSTREAM_DEV_PR_MERGE" main && echo yes)" = "yes" ] \
  && { PASS=$((PASS+1)); say "  PASS  本地 main 包含 base=develop 的 PR merge commit"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  本地 main 不含 base=develop 的 PR merge commit"; }
[ "$(git rev-parse develop)" = "$UPSTREAM_DEV_DEVELOP_BEFORE" ] \
  && { PASS=$((PASS+1)); say "  PASS  base=develop integrate 未改动本地 develop"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  base=develop integrate 改动了本地 develop"; }
run "909 集成记录：integrated_sha=github/main、pr_merge_sha=PR merge" 0 python3 - "$DSH_WT_STATE/tasks/909.json" "$UPSTREAM_DEV_RELEASE" "$UPSTREAM_DEV_PR_MERGE" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
assert d.get("status")=="integrated", d.get("status")
assert d.get("integrated_sha")==sys.argv[2], (d.get("integrated_sha"),sys.argv[2])
assert d.get("pr_merge_sha")==sys.argv[3], (d.get("pr_merge_sha"),sys.argv[3])
assert d.get("integrated_pr")=="909", d.get("integrated_pr")
PY
run "授权 909 cleanup" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 909 cleanup "用户批准清理 base=develop 已合入上游的工作树"
run "909 核验 base=develop PR 后 cleanup 成功" 0 \
  env DSH_WT_ROLE=integrator DSH_WT_TEST_PR_JSON="$PR_JSON_DEV_RELEASED" bash "$WT" cleanup 909 909
[ -d "$WT_UPSTREAM_DEV" ] && { FAIL=$((FAIL+1)); say "  FAIL  909 upstream 工作树仍在"; } || { PASS=$((PASS+1)); say "  PASS  909 upstream 工作树已清理"; }

run "origin/main 镜像未同步时拒绝新 upstream 工作树" fail bash "$WT" create 906 stale-origin --target upstream-main

section "develop 基线文件可继承，但 feature PR 不得修改规则文档"
cd "$CLONE"
git checkout --quiet -B leaky-develop develop
printf 'x\n' > AGENT-RULES.md
# AGENT-RULES.md 在本机被 gitignore，必须 -f 才能真的进入 develop 基线提交（否则用例是空跑）
run "把 AGENT-RULES.md 加入测试 develop 基线" 0 bash -c 'cd "$1" && git add -f AGENT-RULES.md && git -c user.email=t@t -c user.name=t commit -qm "chore: add rules to develop fixture"' _ "$CLONE"
git checkout --quiet develop
git reset --hard --quiet leaky-develop
DEVELOP_SHA="$(git rev-parse develop)"
git push --quiet --force "$GITHUB_BARE" develop:refs/heads/develop
git fetch --quiet github
run "develop 基线已有 Agent-Rules 时仍允许从 develop 建树" 0 bash "$WT" create 902 rules-base
WT_RULES="$DSH_WT_ROOT/issue-902-rules-base"
[ "$(git -C "$WT_RULES" rev-parse HEAD)" = "$DEVELOP_SHA" ] \
  && { PASS=$((PASS+1)); say "  PASS  rules-base 从当前 develop 起步"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  rules-base 起点不是 develop"; }
[ -f "$WT_RULES/AGENT-RULES.md" ] \
  && { PASS=$((PASS+1)); say "  PASS  develop 已有的 Agent-Rules 被继承"; } \
  || { FAIL=$((FAIL+1)); say "  FAIL  develop 的 Agent-Rules 未被继承"; }
printf 'feature-change\n' >> "$WT_RULES/AGENT-RULES.md"
git -C "$WT_RULES" add -f AGENT-RULES.md >/dev/null 2>&1
git -C "$WT_RULES" -c user.email=t@t -c user.name=t commit -qm "test: modify inherited agent rules"
run "feature PR 修改继承的 Agent-Rules 被拒" fail bash -c 'cd "$1" && bash "$2" deliver' _ "$WT_RULES" "$WT_RULES/tools/worktree/worktree.sh"

section "本地 develop 与 github/develop 不一致时拒绝建树"
git checkout --quiet -b github-develop-advanced develop
git -c user.email=t@t -c user.name=t commit --allow-empty -qm "test: advance github develop only"
git push --quiet --force "$GITHUB_BARE" github-develop-advanced:refs/heads/develop
git fetch --quiet github
git checkout --quiet develop
run "本地 develop 落后 github/develop → create 被拒" fail bash "$WT" create 903 stale-base
git push --quiet --force "$GITHUB_BARE" develop:refs/heads/develop
git fetch --quiet github
git branch -D github-develop-advanced >/dev/null 2>&1

section "refresh-baseline：授权后刷新任务基线（issue #58）"
cd "$CLONE"
run "同步测试 develop 与 github/develop" 0 bash -c \
  'git -C "$1" push --quiet --force "$2" develop:refs/heads/develop && git -C "$1" fetch --quiet "$3" develop' \
  _ "$CLONE" "$GITHUB_BARE" github
run "建 refresh 测试树（基线为当前 develop）" 0 bash "$WT" create 907 refresh-probe
WT_REF="$DSH_WT_ROOT/issue-907-refresh-probe"
BASE_OLD="$(git -C "$CLONE" rev-parse develop)"
cd "$WT_REF"
printf 'refresh probe\n' > refresh-probe.txt
git add refresh-probe.txt >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm "test: refresh-baseline fixture"
run "刷新前 verify 通过" 0 bash "$WT" verify
run "刷新前 deliver 通过（旧基线）" 0 bash "$WT" deliver
run "旧基线交付记录已写入" 0 python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d.get("delivered_sha") and d.get("last_verified_sha") and d.get("verification_state")=="passed" else 1)' "$DSH_WT_STATE/tasks/907.json"
# 目标远端 develop 前进（含禁止路径 docs/agents 的上游继承改动），本地 develop 保持旧 tip；
# 随后在功能树里 rebase —— 这正是 issue #58 的现场（rebase 需用户批准，这里作为夹具模拟）。
cd "$CLONE"
git checkout --quiet -b advance-github-develop develop
printf 'upstream doc\n' >> docs/agents/issue-tracker.md
git add -A >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm "docs: github develop advance fixture"
ADV_DEVELOP="$(git rev-parse HEAD)"
git push --quiet --force "$GITHUB_BARE" advance-github-develop:refs/heads/develop
git checkout --quiet develop
git branch -D advance-github-develop >/dev/null 2>&1
git fetch --quiet github develop
cd "$WT_REF"
git -c user.email=t@t -c user.name=t rebase --quiet github/develop
HEAD_AFTER_REBASE="$(git rev-parse HEAD)"
run "rebase 后 HEAD 已前进" 0 bash -c '[ "$1" != "$2" ]' _ "$HEAD_AFTER_REBASE" "$BASE_OLD"
# 复现 #58：未刷新基线时 deliver 把上游继承的 docs/agents 当成分支改动而误拦。
run_fail_with "rebase 后未刷新基线的 deliver 误报 docs/agents（#58 复现）" "docs/agents" bash "$WT" deliver
run_fail_with "未授权 refresh-baseline 被拒（fail-closed）" "授权" bash "$WT" refresh-baseline 907
run "未登记 issue 的 refresh-baseline 被拒" fail bash "$WT" refresh-baseline 999
run_fail_with "非法 issue 参数的 refresh-baseline 被拒" "正整数" bash "$WT" refresh-baseline 0
run "登记 refresh-baseline 授权（绑定 rebase 后 HEAD）" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 907 refresh-baseline "用户批准 rebase 后刷新基线"
# 脏树拒绝（工作树 / 主目录），失败尝试不得消耗授权。
printf 'dirty\n' >> refresh-probe.txt
run_fail_with "工作树脏时 refresh-baseline 被拒" "干净" bash "$WT" refresh-baseline 907
git checkout -- refresh-probe.txt
printf 'main dirty\n' > "$CLONE/main-dirty.txt"
run_fail_with "主目录脏时 refresh-baseline 被拒" "干净" bash "$WT" refresh-baseline 907
rm -f "$CLONE/main-dirty.txt"
# 授权绑定 HEAD：HEAD 变化后旧授权失效。
git -c user.email=t@t -c user.name=t commit --allow-empty -qm "test: head moves after authorization"
run_fail_with "授权绑定 HEAD：HEAD 变化后 refresh 被拒" "授权" bash "$WT" refresh-baseline 907
git reset --hard --quiet "$HEAD_AFTER_REBASE"
run "失败尝试未消耗授权" 0 python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if not d.get("authorizations",{}).get("refresh-baseline",{}).get("used_at") else 1)' "$DSH_WT_STATE/tasks/907.json"
# 新基线必须在 github/develop 历史内；旧基线必须是新基线的祖先（防任意跳变）。
run_fail_with "不在 github/develop 历史中的提交被拒" "github/develop" bash "$WT" refresh-baseline 907 "$HEAD_AFTER_REBASE"
ORPHAN_SHA="$(git -C "$WT_REF" -c user.email=t@t -c user.name=t commit-tree "$HEAD_AFTER_REBASE^{tree}" -m "selftest orphan baseline")"
run "把登记基线改成与 develop 无关联的孤立提交" 0 python3 - "$DSH_WT_STATE/tasks/907.json" "$ORPHAN_SHA" <<'PY'
import json,sys
p,orphan=sys.argv[1:3]
d=json.load(open(p)); d["baseline"]=orphan
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PY
run_fail_with "旧基线不是新基线祖先时被拒（防任意跳变）" "不是新基线" bash "$WT" refresh-baseline 907
run "恢复登记基线以便成功刷新" 0 python3 - "$DSH_WT_STATE/tasks/907.json" "$BASE_OLD" <<'PY'
import json,sys
p,base=sys.argv[1:3]
d=json.load(open(p)); d["baseline"]=base
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PY
run "授权后刷新基线成功" 0 bash "$WT" refresh-baseline 907
run "刷新后基线/历史正确且旧证据全部清空" 0 python3 - "$DSH_WT_STATE/tasks/907.json" "$ADV_DEVELOP" "$BASE_OLD" <<'PY'
import json,sys
p,new,old=sys.argv[1:4]
d=json.load(open(p))
assert d.get("baseline")==new, ("baseline",d.get("baseline"),new)
assert d.get("baseline_ref")=="develop", d.get("baseline_ref")
assert d.get("baseline_updated_by")=="selftest-writer", d.get("baseline_updated_by")
assert d.get("baseline_updated_at"), "缺少 baseline_updated_at"
hist=d.get("baseline_history") or []
assert hist and hist[-1].get("baseline")==old and hist[-1].get("new_baseline")==new, hist
for key in ("verification_state","verification_attempt_sha","last_verified_sha","last_report",
            "last_failed_sha","last_failed_gates","baseline_verification_state","baseline_attempt_sha",
            "last_baseline_report","last_baseline_sha","last_baseline_failed_gates",
            "delivered_sha","delivered_at"):
    assert key not in d, key
assert d.get("status")=="baseline-refreshed", d.get("status")
assert d.get("authorizations",{}).get("refresh-baseline",{}).get("used_at"), "授权未标记已使用"
PY
run "刷新基线写审计（事件列 + issue/old/new，而非仅命中 authorize 行）" 0 bash -c '
  awk -F"\t" -v old="$2" -v new="$3" '"'"'$3=="refresh-baseline" && $0 ~ ("issue=907") && index($0, old) && index($0, new) {found=1} END{exit found?0:1}'"'"' "$1"
' _ "$DSH_WT_STATE/audit.log" "$BASE_OLD" "$ADV_DEVELOP"
run_fail_with "刷新后未重新 verify 时 deliver 被拒（旧证据已作废）" "验证报告" bash "$WT" deliver
run_fail_with "同一份授权不能二次使用" "授权" bash "$WT" refresh-baseline 907
run "刷新后重新 verify" 0 bash "$WT" verify
run "刷新后 deliver 使用新基线通过（不再误报 docs）" 0 bash "$WT" deliver
run "交付摘要记录新基线" 0 bash -c 'grep -q "$2" "$1"/907-delivery-*.md' _ "$DSH_WT_STATE/reports" "$ADV_DEVELOP"
run "新基线下 PR diff 不含继承的 docs/agents" 0 bash -c 'git -C "$1" diff --quiet "$2" HEAD -- docs/agents' _ "$WT_REF" "$ADV_DEVELOP"


section "refresh-baseline：评审补强（#58 major/minor）"
cd "$CLONE"
# 远端与本地 develop 对齐到当前 develop（作为 B0），再建 908。
run "同步测试 develop 到 github/develop" 0 bash -c \
  'git -C "$1" push --quiet --force "$2" develop:refs/heads/develop && git -C "$1" fetch --quiet "$3" develop' \
  _ "$CLONE" "$GITHUB_BARE" github
B0="$(git -C "$CLONE" rev-parse develop)"
run "建评审补强测试树 908（基线 B0）" 0 bash "$WT" create 908 refresh-review
WT_RV="$DSH_WT_ROOT/issue-908-refresh-review"
cd "$WT_RV"
printf 'review probe\n' > review-probe.txt
git add review-probe.txt >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm "test: refresh review fixture"
# 目标远端前进到 B1（含禁止路径 docs/agents 改动），功能树 rebase 后 HEAD 含 B1。
cd "$CLONE"
git checkout --quiet -b review-advance develop
printf 'upstream doc B1\n' >> docs/agents/issue-tracker.md
git add -A >/dev/null 2>&1
git -c user.email=t@t -c user.name=t commit -qm "docs: review advance B1"
B1="$(git rev-parse HEAD)"
git push --quiet --force "$GITHUB_BARE" review-advance:refs/heads/develop
git checkout --quiet develop
git branch -D review-advance >/dev/null 2>&1
cd "$WT_RV"
git fetch --quiet github develop
git -c user.email=t@t -c user.name=t rebase --quiet github/develop
H_RV="$(git rev-parse HEAD)"
BR_RV="$(git rev-parse --abbrev-ref HEAD)"
run "908 的 HEAD 已含 B1" 0 git merge-base --is-ancestor "$B1" "$H_RV"
# 非 integrator 不能登记 refresh-baseline 授权。
run_fail_with "非集成角色不能登记 refresh-baseline 授权" "集成" env -u DSH_WT_ROLE bash "$WT" authorize 908 refresh-baseline "非集成角色尝试"
# 先按 B1 生成有效证据（模拟刷新后的状态），再把登记基线改回 B0 以模拟 stale baseline。
run "把登记基线设为 B1 以便生成有效证据" 0 python3 - "$DSH_WT_STATE/tasks/908.json" "$B1" <<'PY2'
import json,sys
p,b=sys.argv[1:3]; d=json.load(open(p)); d["baseline"]=b
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PY2
run "908 verify" 0 bash "$WT" verify
run "908 deliver" 0 bash "$WT" deliver
run "把登记基线改回 B0（保留 HEAD 与有效证据，模拟 stale baseline）" 0 python3 - "$DSH_WT_STATE/tasks/908.json" "$B0" "$B1" <<'PY3'
import json,sys
p,b0,b1=sys.argv[1:4]; d=json.load(open(p))
d["baseline"]=b0
d["authorizations"].setdefault("exception",{})["baseline_report"]="/tmp/fake-report.md"
d["baseline_verification_state"]="complete"
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PY3
run "登记 refresh-baseline 授权（integrator，绑定 HEAD）" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 908 refresh-baseline "用户批准同 HEAD 刷新基线"
# 分支归属：同 SHA 其它分支 / detached HEAD 必须被拒。
git checkout --quiet -b review-other-branch
run_fail_with "同 SHA 其它分支被拒（分支归属）" "不一致" bash "$WT" refresh-baseline 908
git checkout --quiet "$BR_RV"
git checkout --quiet --detach
run_fail_with "detached HEAD 被拒（分支归属）" "分离" bash "$WT" refresh-baseline 908
git checkout --quiet "$BR_RV"
# 非写入者被拒。
run_fail_with "非写入者被拒（require_writer）" "写入者" env DSH_SESSION_ID=intruder bash "$WT" refresh-baseline 908
# 同 HEAD 刷新：证据必须被清空，deliver 因缺证据被拒（而非 SHA 不匹配）。
run "同 HEAD 刷新基线（B0 → B1）" 0 bash "$WT" refresh-baseline 908
run "同 HEAD 刷新后 HEAD 未变" 0 bash -c '[ "$1" = "$2" ]' _ "$(git rev-parse HEAD)" "$H_RV"
run "同 HEAD 刷新后证据与 exception 全部清空、status 回到未验证" 0 python3 - "$DSH_WT_STATE/tasks/908.json" "$B1" <<'PY4'
import json,sys
p,b1=sys.argv[1:3]; d=json.load(open(p))
assert d.get("baseline")==b1, d.get("baseline")
for k in ("verification_state","last_report","last_verified_sha","delivered_sha","delivered_at",
          "baseline_verification_state","last_baseline_report","last_baseline_sha"):
    assert k not in d, k
assert "exception" not in d.get("authorizations",{}), d.get("authorizations")
assert d.get("status")=="baseline-refreshed", d.get("status")
assert d.get("authorizations",{}).get("refresh-baseline",{}).get("used_at")
PY4
run_fail_with "同 HEAD 刷新后 deliver 因缺证据被拒（不是 SHA 不匹配）" "验证报告" bash "$WT" deliver
# 写失败 / 替换后不确定 / 审计失败三条失败路径（测试注入）。
run "重置基线为 B0 以复用刷新路径" 0 python3 - "$DSH_WT_STATE/tasks/908.json" "$B0" <<'PY5'
import json,sys
p,b0=sys.argv[1:3]; d=json.load(open(p)); d["baseline"]=b0
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PY5
run "登记授权（写失败用例）" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 908 refresh-baseline "写失败用例"
run_fail_with "登记写入失败时明确报错" "写入失败" env DSH_WT_TEST_REFRESH_WRITE_FAIL=1 bash "$WT" refresh-baseline 908
run "写失败后登记仍是旧基线" 0 python3 - "$DSH_WT_STATE/tasks/908.json" "$B0" <<'PY6'
import json,sys
p,b0=sys.argv[1:3]; d=json.load(open(p)); sys.exit(0 if d.get("baseline")==b0 else 1)
PY6
run "登记授权（不确定提交态用例）" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 908 refresh-baseline "替换后确认失败用例"
run_fail_with "替换后确认失败时不谎报成功" "不确定" env DSH_WT_TEST_REFRESH_WRITE_FAIL=uncertain bash "$WT" refresh-baseline 908
run "不确定注入后登记已更新（baseline/used_at/证据清空，非恢复后自证）" 0 python3 - "$DSH_WT_STATE/tasks/908.json" "$B1" <<'PYU'
import json,sys
p,b1=sys.argv[1:3]; d=json.load(open(p))
assert d.get("baseline")==b1, d.get("baseline")
assert d.get("authorizations",{}).get("refresh-baseline",{}).get("used_at"), "used_at 缺失"
for k in ("verification_state","last_report","last_verified_sha","delivered_sha"):
    assert k not in d, k
PYU
run "备份登记文件（损坏夹具用）" 0 cp "$DSH_WT_STATE/tasks/908.json" "$TMP/task908.bak"
run "重置基线为 B0（损坏用例）" 0 python3 - "$DSH_WT_STATE/tasks/908.json" "$B0" <<'PYC'
import json,sys
p,b0=sys.argv[1:3]; d=json.load(open(p)); d["baseline"]=b0
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PYC
run "登记授权（损坏登记用例）" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 908 refresh-baseline "损坏登记用例"
run_fail_with "登记被写坏/不可解析时不得声称可重试" "不确定" env DSH_WT_TEST_REFRESH_WRITE_FAIL=corrupt bash "$WT" refresh-baseline 908
run "恢复损坏的登记文件" 0 cp "$TMP/task908.bak" "$DSH_WT_STATE/tasks/908.json"
run "恢复基线为 B1（后续用例依赖）" 0 python3 - "$DSH_WT_STATE/tasks/908.json" "$B1" <<'PYD'
import json,sys
p,b1=sys.argv[1:3]; d=json.load(open(p)); d["baseline"]=b1
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PYD

run "重置基线为 B0（审计失败用例）" 0 python3 - "$DSH_WT_STATE/tasks/908.json" "$B0" <<'PY8'
import json,sys
p,b0=sys.argv[1:3]; d=json.load(open(p)); d["baseline"]=b0
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PY8
run "登记授权（审计失败用例）" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 908 refresh-baseline "审计失败用例"
run_fail_with "审计写入失败时非零退出并明确提示" "审计" env DSH_WT_TEST_REFRESH_AUDIT_FAIL=1 bash "$WT" refresh-baseline 908
run "重置基线为 B0（注入拒绝用例）" 0 python3 - "$DSH_WT_STATE/tasks/908.json" "$B0" <<'PYR'
import json,sys
p,b0=sys.argv[1:3]; d=json.load(open(p)); d["baseline"]=b0
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PYR
run "登记授权（注入拒绝用例）" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 908 refresh-baseline "注入拒绝用例"
TASK_DIGEST_BEFORE="$(sha256sum "$DSH_WT_STATE/tasks/908.json" | awk '{print $1}')"
run_fail_with "非合成上下文拒绝 WRITE_FAIL 注入（写前 fail-closed）" "测试注入" env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_TEST_REFRESH_WRITE_FAIL=1 bash "$WT" refresh-baseline 908
run_fail_with "非合成上下文拒绝 AUDIT_FAIL 注入（写前 fail-closed）" "测试注入" env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_TEST_REFRESH_AUDIT_FAIL=1 bash "$WT" refresh-baseline 908
DLV_DIGEST_BEFORE="$(sha256sum "$DSH_WT_STATE/tasks/907.json" | awk '{print $1}')"
run_fail_with "非合成上下文对任意命令生效：authorize 挖到注入即拒绝" "测试注入" env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_TEST_REFRESH_WRITE_FAIL=1 bash "$WT" authorize 907 push "injection probe"
run "注入拒绝后 907 登记摘要不变（authorize）" 0 bash -c '[ "$1" = "$2" ]' _ "$(sha256sum "$DSH_WT_STATE/tasks/907.json" | awk '{print $1}')" "$DLV_DIGEST_BEFORE"
run_fail_with "非合成上下文对任意命令生效：deliver 挖到注入即拒绝" "测试注入" env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_TEST_REFRESH_AUDIT_FAIL=1 bash "$WT" deliver
run "注入拒绝后 907 登记摘要不变（deliver）" 0 bash -c '[ "$1" = "$2" ]' _ "$(sha256sum "$DSH_WT_STATE/tasks/907.json" | awk '{print $1}')" "$DLV_DIGEST_BEFORE"
run "注入拒绝后登记摘要不变、无刷新" 0 bash -c '[ "$1" = "$2" ]' _ "$(sha256sum "$DSH_WT_STATE/tasks/908.json" | awk '{print $1}')" "$TASK_DIGEST_BEFORE"
run_fail_with "非合成上下文拒绝测试注入变量（不得在生产伪造写/审计失败）" "测试注入" env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_TEST_REFRESH_WRITE_FAIL=1 bash "$WT" refresh-baseline 908
# 第三祖先：远端 tip 前进但 HEAD 尚未包含 → 必须拒绝。
cd "$CLONE"
git checkout --quiet -b review-advance2 "$B1"
git -c user.email=t@t -c user.name=t commit --allow-empty -qm "test: review advance B2"
B2="$(git rev-parse HEAD)"
git push --quiet --force "$GITHUB_BARE" review-advance2:refs/heads/develop
git checkout --quiet develop
git branch -D review-advance2 >/dev/null 2>&1
cd "$WT_RV"
run "同步 github/develop 到 B2" 0 git fetch --quiet github develop
run "登记授权（第三祖先用例）" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 908 refresh-baseline "第三祖先用例"
run_fail_with "新基线不是 HEAD 祖先时被拒（第三祖先）" "不是当前 HEAD 的祖先" bash "$WT" refresh-baseline 908 "$B2"

section "#226 node-tests 必需门禁：真实 verify / 证据契约 / 集成引导（隔离夹具）"
# 在独立最小仓库夹具里跑**真实** verify（required 模式，不使用合成门禁开关）：
#   - node-tests 真实执行 node --test test/*.mjs test/*.js（夹具自带 tiny 用例）；
#   - 其余五项门禁由夹具里的平凡脚本 / 假 flutter / 假 gradlew 执行（生产路径的门禁集合、
#     fail-closed 规则与报告契约不变，不绕过任何仓库门禁逻辑）。
make_node_fixture() { # <base> <failing-baseline: 0|1>
  local b="$1" failing="${2:-0}"
  mkdir -p "$b/fix/tools/worktree" "$b/fix/tools/gates" "$b/fix/dsh-mobile-app/android/gradle/wrapper" "$b/fix/test" \
    "$b/fake-sdk/bin/cache/artifacts/gradle_wrapper/gradle/wrapper" "$b/fakebin" "$b/fakebin-nosuid"
  printf '#!/usr/bin/env bash\necho "[fake flutter] $*"\nexit 0\n' > "$b/fake-sdk/bin/flutter"
  chmod +x "$b/fake-sdk/bin/flutter"
  printf '#!/usr/bin/env bash\necho "[fake gradlew] $*"\nexit 0\n' > "$b/fake-sdk/bin/cache/artifacts/gradle_wrapper/gradlew"
  chmod +x "$b/fake-sdk/bin/cache/artifacts/gradle_wrapper/gradlew"
  printf 'fake-jar' > "$b/fake-sdk/bin/cache/artifacts/gradle_wrapper/gradle/wrapper/gradle-wrapper.jar"
  printf 'distributionUrl=https://example.invalid/gradle.zip\n' > "$b/fake-sdk/bin/cache/artifacts/gradle_wrapper/gradle/wrapper/gradle-wrapper.properties"
  # 假 curl：仅用于 integrate 的 PR 合并核验（返回 FAKE_PR_JSON，不走网络）。
  printf '#!/usr/bin/env bash\nif [ -n "${FAKE_PR_JSON:-}" ]; then printf "%%s" "$FAKE_PR_JSON"; exit 0; fi\nexit 22\n' > "$b/fakebin/curl"
  chmod +x "$b/fakebin/curl"
  cp -p "$b/fakebin/curl" "$b/fakebin-nosuid/curl"
  # 假 setpriv：模拟"环境不支持降权"（只有 root 路径会调用 setpriv）。
  printf '#!/usr/bin/env bash\nexit 1\n' > "$b/fakebin-nosuid/setpriv"
  chmod +x "$b/fakebin-nosuid/setpriv"
  local repo="$b/fix"
  (
    cd "$repo" || exit 1
    git init -q -b develop; git config user.email selftest@local; git config user.name selftest
    cp -p "$REPO_SRC/tools/worktree/worktree.sh" "$REPO_SRC/tools/worktree/worktree-selftest.sh" tools/worktree/
    cp -p "$REPO_SRC/tools/proxy-env.sh" tools/proxy-env.sh
    printf 'console.log("fixture timeline ok");\n' > tools/gates/timeline-contract-check.mjs
    printf 'console.log("fixture account usage ok");\n' > tools/gates/account-usage-check.mjs
    printf 'distributionUrl=https://example.invalid/gradle.zip\n' > dsh-mobile-app/android/gradle/wrapper/gradle-wrapper.properties
    printf 'name: fixture\nversion: 1.0.0+1\n' > dsh-mobile-app/pubspec.yaml
    printf 'name: fixture\nversion: 1.0.0+1\n' > dsh-mobile-app/pubspec.lock
    printf '{"name":"fixture","version":"0.0.0"}\n' > package.json
    printf '.env\nnode_modules/\ndsh-mobile-app/android/gradlew\ndsh-mobile-app/android/gradle/wrapper/gradle-wrapper.jar\ndsh-mobile-app/android/.gradle/\ntest/ignored-fail.test.mjs\n' > .gitignore
    if [ "$failing" = "1" ]; then
      cat > test/alpha.test.mjs <<'EOF'
import test from "node:test";
import assert from "node:assert/strict";
test("fixture baseline failing node test", () => { assert.equal(1, 2); });
EOF
    else
      cat > test/alpha.test.mjs <<'EOF'
import test from "node:test";
import assert from "node:assert/strict";
test("fixture mjs passes", () => { assert.equal(1 + 1, 2); });
EOF
    fi
    cat > test/beta.test.js <<'EOF'
import test from "node:test";
import assert from "node:assert/strict";
test("fixture js passes", () => { assert.equal(2 + 2, 4); });
EOF
    cat > test/isolation.test.mjs <<'EOF'
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
test("node-tests gate isolates HOME/XDG/TMPDIR and points plugin at its own tree", () => {
  assert.equal(process.env.DSH_MOBILE_PLUGIN, path.join(repoRoot, "lib", "index.js"));
  const home = process.env.HOME;
  assert.ok(home && home !== "/home/mark", "HOME must be an isolated temp dir");
  for (const key of ["DSH_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]) {
    const value = process.env[key];
    assert.ok(value, `${key} must be set`);
    assert.ok(value.startsWith(home), `${key}=${value} must be under isolated HOME=${home}`);
  }
  // TMPDIR 显式固定 /tmp（host-canary / turn-tail 用例把 /tmp 当约定），不得继承外部毒值。
  assert.equal(process.env.TMPDIR, "/tmp");
});
EOF
    git add -A && git commit -qm "fixture init"
    git branch main
    git init -q --bare "$b/github.git"
    git remote add github "$b/github.git"
    git push -q github main:refs/heads/main develop:refs/heads/develop
    git fetch -q github
    printf 'DSH_FLUTTER_SDK=%s\nDSH_PROXY_ENABLED=0\n' "$b/fake-sdk" > .env
    # 主目录 develop 也有被 ignore 的 gradlew/wrapper（与真实主目录一致，供 integrate 的
    # develop 集成门禁使用；不进入 git 视野）。
    printf '#!/usr/bin/env bash\necho "[fake gradlew main] $*"\nexit 0\n' > dsh-mobile-app/android/gradlew
    chmod +x dsh-mobile-app/android/gradlew
    mkdir -p dsh-mobile-app/android/gradle/wrapper
    printf 'fake-jar' > dsh-mobile-app/android/gradle/wrapper/gradle-wrapper.jar
  )
}
fix_env() { # 夹具命令环境：真实门禁（无合成开关）；故意注入外部 XDG/插件/临时目录值验证隔离
  env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES \
    DSH_WT_MAIN="$FIX_MAIN" DSH_WT_ROOT="$FIX_WT_ROOT" DSH_WT_STATE="$FIX_STATE" \
    DSH_SESSION_ID=selftest-writer PATH="$FIX_PATH_PREFIX${PATH}" \
    DSH_MOBILE_PLUGIN="$FIX/poison-plugin.js" XDG_STATE_HOME="$FIX/poison-state" \
    XDG_RUNTIME_DIR="$FIX/poison-run" TMPDIR="$FIX/tmp" "$@"
}
FIX="$TMP/nodefix"; FIX_MAIN="$FIX/fix"; FIX_WT_ROOT="$FIX/wt"; FIX_STATE="$FIX/state"
FIX_PATH_PREFIX="$FIX/fakebin:"
make_node_fixture "$FIX" 0
mkdir -p "$FIX/tmp"
FIX_TASK="$FIX_WT_ROOT/issue-950-fixture-one"
cd "$FIX_MAIN"
run "真实夹具：create" 0 fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" create 950 fixture-one
cd "$FIX_TASK"
run "真实夹具：init（假 SDK 下）" 0 fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" init
run "真实夹具：任务提交" 0 git -C "$FIX_TASK" -c user.email=t@t -c user.name=t commit --allow-empty -qm "task change"
run "真实 verify：六项必需门禁全绿（node-tests 实际执行）" 0 fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" verify
FIX_REPORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_report"])' "$FIX_STATE/tasks/950.json")"
FIX_SHA="$(git -C "$FIX_TASK" rev-parse HEAD)"
run "报告 v2 绑定 issue/commit 且 node-tests=pass/executed" 0 python3 - "$FIX_REPORT" "$FIX_SHA" <<'PYR'
import json,re,sys
rep,sha=sys.argv[1:3]; text=open(rep,encoding="utf-8").read()
m=re.search(r"<!--GATES (\{.*\})-->", text); d=json.loads(m.group(1))
assert d["version"]==2 and d["issue"]=="950" and d["commit"]==sha and d["mode"]=="required", d
assert d["results"]["node-tests"]=={"status":"pass","kind":"executed"}, d["results"]
assert set(d["results"])=={"flutter-analyze","flutter-test","timeline-contract","account-usage","kotlin-usage-panel","node-tests"}
PYR
run "任务登记记录 last_report_version=2" 0 python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["last_report_version"]==2' "$FIX_STATE/tasks/950.json"
run "真实 verify 后 deliver 成功" 0 fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" deliver
# TMPDIR 路径含单引号：node-tests 的临时 clone 固定 /tmp + 变量式 trap 清理，不得因引号出错。
mkdir -p "$TMP/quote' tmp"
run "TMPDIR 含单引号时真实 verify 仍通过（node-tests 安全清理）" 0 fix_env env TMPDIR="$TMP/quote' tmp" bash "$FIX_MAIN/tools/worktree/worktree.sh" verify
# root 路径下 node-tests 在 /tmp 干净 clone 执行：工作树里的 ignored 失败测试不应被执行。
if [ "$(id -u)" -eq 0 ]; then
  printf 'import test from "node:test"; test("ignored", () => { throw new Error("ignored file must not run in clean clone"); });\n' > "$FIX_TASK/test/ignored-fail.test.mjs"
  run "root verify 忽略工作树 ignored 文件（干净 clone 固定 HEAD）" 0 fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" verify
  rm -f "$FIX_TASK/test/ignored-fail.test.mjs"
fi
# 故意让 Node 测试失败：verify 必须红，且报告记录 node-tests executed 失败；deliver 拒绝。
cat > "$FIX_TASK/test/alpha.test.mjs" <<'EOF'
import test from "node:test";
import assert from "node:assert/strict";
test("fixture failing on purpose", () => { assert.equal(1, 2); });
EOF
run "故意失败：提交失败用例" 0 git -C "$FIX_TASK" -c user.email=t@t -c user.name=t commit -qam "fail node test"
run "故意让 Node 测试失败 → verify 必须红" fail fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" verify
FAIL_REPORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_report"])' "$FIX_STATE/tasks/950.json")"
run "失败被归因到 node-tests（executed）" 0 python3 - "$FAIL_REPORT" "$FIX_STATE/tasks/950.json" <<'PYF'
import json,re,sys
rep,task=sys.argv[1:3]; text=open(rep,encoding="utf-8").read()
d=json.loads(re.search(r"<!--GATES (\{.*\})-->", text).group(1))
assert d["results"]["node-tests"]=={"status":"fail","kind":"executed"}, d["results"]["node-tests"]
t=json.load(open(task,encoding="utf-8"))
assert t["last_failed_gates"]=="node-tests" and t["verification_state"]=="failed", (t.get("last_failed_gates"),t.get("verification_state"))
PYF
run_fail_with "node-tests 失败时 deliver 被拒" "verify 失败" fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" deliver
# 修复测试 → verify 通过；再做报告篡改（剥掉 node / 降级 v1 / 改 issue）必须被拒。
git -C "$FIX_TASK" checkout -q HEAD~1 -- test/alpha.test.mjs
run "修复 Node 测试" 0 git -C "$FIX_TASK" -c user.email=t@t -c user.name=t commit -qm "fix node test"
run "修复后 verify 恢复全绿" 0 fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" verify
GOOD_REPORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_report"])' "$FIX_STATE/tasks/950.json")"
cp "$GOOD_REPORT" "$TMP/fix-report-good.md"
python3 - "$GOOD_REPORT" <<'PYT'
import json,re,sys
p=sys.argv[1]; t=open(p,encoding="utf-8").read()
m=re.search(r"<!--GATES (\{.*\})-->", t); d=json.loads(m.group(1)); d["results"].pop("node-tests",None)
open(p,"w",encoding="utf-8").write(t[:m.start()]+"<!--GATES "+json.dumps(d)+"-->"+t[m.end():])
PYT
run_fail_with "剥掉 node-tests 的 v2 报告被拒（不得少跑门禁）" "验证报告结构不完整" fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" deliver
cp "$TMP/fix-report-good.md" "$GOOD_REPORT"
python3 - "$GOOD_REPORT" <<'PYT'
import json,re,sys
p=sys.argv[1]; t=open(p,encoding="utf-8").read()
m=re.search(r"<!--GATES (\{.*\})-->", t); d=json.loads(m.group(1))
d.pop("version",None); d.pop("issue",None); d.pop("commit",None); d["results"].pop("node-tests",None)
open(p,"w",encoding="utf-8").write(t[:m.start()]+"<!--GATES "+json.dumps(d)+"-->"+t[m.end():])
PYT
run_fail_with "把新报告降级成 v1 五门格式被拒（禁止旧版本绕过）" "版本/任务绑定不匹配" fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" deliver
cp "$TMP/fix-report-good.md" "$GOOD_REPORT"
python3 - "$GOOD_REPORT" <<'PYT'
import json,re,sys
p=sys.argv[1]; t=open(p,encoding="utf-8").read()
m=re.search(r"<!--GATES (\{.*\})-->", t); d=json.loads(m.group(1)); d["issue"]="951"
open(p,"w",encoding="utf-8").write(t[:m.start()]+"<!--GATES "+json.dumps(d)+"-->"+t[m.end():])
PYT
run_fail_with "换 issue 的报告被拒（任务绑定）" "版本/任务绑定不匹配" fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" deliver
cp "$TMP/fix-report-good.md" "$GOOD_REPORT"
run "报告恢复原样后可交付" 0 fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" deliver
# 环境不支持非 root 执行（root 环境模拟 setpriv 失效）→ node-tests fail+skipped，不可交付/开例外。
if [ "$(id -u)" -eq 0 ]; then
  FIX_PATH_PREFIX="$FIX/fakebin-nosuid:"
  run_fail_with "环境不支持降权时 node-tests 记 skipped 并使 verify 失败" "node-tests (skipped" fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" verify
  SKIP_REPORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_report"])' "$FIX_STATE/tasks/950.json")"
  run "skipped 报告结构：status=fail kind=skipped（不得冒充 pass）" 0 python3 - "$SKIP_REPORT" <<'PYS'
import json,re,sys
text=open(sys.argv[1],encoding="utf-8").read()
d=json.loads(re.search(r"<!--GATES (\{.*\})-->", text).group(1))
assert d["results"]["node-tests"]=={"status":"fail","kind":"skipped"}, d["results"]["node-tests"]
PYS
  run_fail_with "skipped 时 deliver 被拒" "verify 失败" fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" deliver
  run "环境不支持时仍可留基线证据（记录 skipped）" 0 fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" verify-baseline 950
  FIX_SKIP_BR="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_baseline_report"])' "$FIX_STATE/tasks/950.json")"
  FIX_HEAD="$(git -C "$FIX_TASK" rev-parse HEAD)"
  run_fail_with "skipped 不能开基线例外" "未实际执行的门禁" env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_ROLE=integrator DSH_WT_MAIN="$FIX_MAIN" DSH_WT_ROOT="$FIX_WT_ROOT" DSH_WT_STATE="$FIX_STATE" DSH_SESSION_ID=selftest-writer PATH="$FIX_PATH_PREFIX${PATH}" bash "$FIX_MAIN/tools/worktree/worktree.sh" authorize-exception 950 "$FIX_HEAD" node-tests "$FIX_SKIP_BR" "selftest 尝试用 skipped 开例外"
  FIX_PATH_PREFIX="$FIX/fakebin:"
  run "恢复正常门禁环境后重新 verify 全绿" 0 fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" verify
  run "恢复后 deliver 成功" 0 fix_env bash "$FIX_MAIN/tools/worktree/worktree.sh" deliver
fi
# 旧主树脚本（未含 #226）不认 v2 报告 → integrate 被拒；从已验证的任务脚本执行 integrate 成功。
FIX_DELIVERED="$(git -C "$FIX_TASK" rev-parse HEAD)"
run "夹具登记 integrate 授权" 0 env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_ROLE=integrator DSH_WT_MAIN="$FIX_MAIN" DSH_WT_ROOT="$FIX_WT_ROOT" DSH_WT_STATE="$FIX_STATE" DSH_SESSION_ID=selftest-writer PATH="$FIX/fakebin:$PATH" bash "$FIX_MAIN/tools/worktree/worktree.sh" authorize 950 integrate "selftest 批准"
(
  cd "$FIX_MAIN" || exit 1
  base_tip="$(git rev-parse develop)"
  git merge --no-ff --no-edit feature/fixture-one >/dev/null 2>&1 || exit 1
  git push -q github develop
  fix_merge="$(git rev-parse HEAD)"
  git reset --hard -q "$base_tip"
  git fetch -q github develop
  printf '%s' "$fix_merge" > "$TMP/fix-merge-sha"
)
FIX_MERGE="$(cat "$TMP/fix-merge-sha")"
FIX_PR_JSON="$(python3 -c 'import json,sys; print(json.dumps({"merged_at":"2026-12-14T00:00:00Z","state":"closed","base":{"ref":"develop","repo":{"full_name":"marktrue-ahu/dsh-mobile-remote"}},"head":{"repo":{"full_name":"marktrue-ahu/dsh-mobile-remote"},"ref":"feature/fixture-one","sha":sys.argv[1]},"merge_commit_sha":sys.argv[2]}))' "$FIX_DELIVERED" "$FIX_MERGE")"
# 旧脚本：从临时克隆的历史取 #226 之前的 worktree.sh（旧扁平路径）放进夹具 tools/。
mkdir -p "$FIX/old/tools"
cp -p "$FIX_MAIN/tools/proxy-env.sh" "$FIX/old/tools/proxy-env.sh"
OLD_WT_SHA=""
while read -r sha; do
  git -C "$CLONE" cat-file -e "$sha:tools/worktree.sh" 2>/dev/null || continue
  # 不要用 `git show ... | grep -q`：grep -q 命中即早退，git show 收到 SIGPIPE(141)，
  # 在 pipefail 下 `&& continue` 永不生效（#228 review P2-1）。先取内容再匹配。
  content="$(git -C "$CLONE" show "$sha:tools/worktree.sh" 2>/dev/null)" || continue
  case "$content" in
    *node-tests*) continue ;;
  esac
  OLD_WT_SHA="$sha"; break
done < <(git -C "$CLONE" rev-list --all -- tools/worktree.sh)
[ -n "$OLD_WT_SHA" ] && git -C "$CLONE" show "$OLD_WT_SHA:tools/worktree.sh" > "$FIX/old/tools/old-worktree.sh" 2>/dev/null || true
if [ -s "$FIX/old/tools/old-worktree.sh" ] && ! grep -q 'node-tests' "$FIX/old/tools/old-worktree.sh"; then
  cd "$FIX_MAIN"
  run_fail_with "旧主树脚本不认 v2 报告：integrate 被拒" "缺少有效验证证据" env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_MAIN="$FIX_MAIN" DSH_WT_ROOT="$FIX_WT_ROOT" DSH_WT_STATE="$FIX_STATE" DSH_SESSION_ID=selftest-writer DSH_WT_ROLE=integrator PATH="$FIX/fakebin:$PATH" FAKE_PR_JSON="$FIX_PR_JSON" bash "$FIX/old/tools/old-worktree.sh" integrate 950 777
fi
run "从已验证的任务脚本执行 integrate 成功（fast-forward develop + 真实门禁）" 0 env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_MAIN="$FIX_MAIN" DSH_WT_ROOT="$FIX_WT_ROOT" DSH_WT_STATE="$FIX_STATE" DSH_SESSION_ID=selftest-writer DSH_WT_ROLE=integrator PATH="$FIX/fakebin:$PATH" FAKE_PR_JSON="$FIX_PR_JSON" bash "$FIX_TASK/tools/worktree/worktree.sh" integrate 950 777
run "夹具 develop 已快进到 PR merge SHA" 0 bash -c '[ "$(git -C "$1" rev-parse develop)" = "$2" ]' _ "$FIX_MAIN" "$FIX_MERGE"
run "夹具任务状态 integrated" 0 python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["status"]=="integrated"' "$FIX_STATE/tasks/950.json"

section "#226 例外：基线/当前同为 node-tests executed 失败才可批准；skipped 不可"
FIX2="$TMP/nodefix2"; FIX2_MAIN="$FIX2/fix"; FIX2_WT_ROOT="$FIX2/wt"; FIX2_STATE="$FIX2/state"
make_node_fixture "$FIX2" 1
cd "$FIX2_MAIN"
run "夹具2：create" 0 env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_MAIN="$FIX2_MAIN" DSH_WT_ROOT="$FIX2_WT_ROOT" DSH_WT_STATE="$FIX2_STATE" DSH_SESSION_ID=selftest-writer PATH="$FIX2/fakebin:$PATH" bash "$FIX2_MAIN/tools/worktree/worktree.sh" create 951 fixture-two
FIX2_TASK="$FIX2_WT_ROOT/issue-951-fixture-two"
cd "$FIX2_TASK"
run "夹具2：init" 0 env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_MAIN="$FIX2_MAIN" DSH_WT_ROOT="$FIX2_WT_ROOT" DSH_WT_STATE="$FIX2_STATE" DSH_SESSION_ID=selftest-writer PATH="$FIX2/fakebin:$PATH" bash "$FIX2_MAIN/tools/worktree/worktree.sh" init
run "夹具2：提交（不修基线失败测试）" 0 git -C "$FIX2_TASK" -c user.email=t@t -c user.name=t commit --allow-empty -qm "task change with baseline failure"
run "基线失败 + 当前失败：verify 红" fail env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_MAIN="$FIX2_MAIN" DSH_WT_ROOT="$FIX2_WT_ROOT" DSH_WT_STATE="$FIX2_STATE" DSH_SESSION_ID=selftest-writer PATH="$FIX2/fakebin:$PATH" bash "$FIX2_MAIN/tools/worktree/worktree.sh" verify
FIX2_SHA="$(git -C "$FIX2_TASK" rev-parse HEAD)"
run_fail_with "无例外时 deliver 被拒" "verify 失败" env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_MAIN="$FIX2_MAIN" DSH_WT_ROOT="$FIX2_WT_ROOT" DSH_WT_STATE="$FIX2_STATE" DSH_SESSION_ID=selftest-writer PATH="$FIX2/fakebin:$PATH" bash "$FIX2_MAIN/tools/worktree/worktree.sh" deliver
run "夹具2：真实 verify-baseline（基线同样 node-tests executed 失败）" 0 env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_MAIN="$FIX2_MAIN" DSH_WT_ROOT="$FIX2_WT_ROOT" DSH_WT_STATE="$FIX2_STATE" DSH_SESSION_ID=selftest-writer PATH="$FIX2/fakebin:$PATH" bash "$FIX2_MAIN/tools/worktree/worktree.sh" verify-baseline 951
FIX2_BR="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["last_baseline_report"])' "$FIX2_STATE/tasks/951.json")"
run "同门禁集且同为 executed 失败 → 登记例外成功" 0 env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_ROLE=integrator DSH_WT_MAIN="$FIX2_MAIN" DSH_WT_ROOT="$FIX2_WT_ROOT" DSH_WT_STATE="$FIX2_STATE" DSH_SESSION_ID=selftest-writer PATH="$FIX2/fakebin:$PATH" bash "$FIX2_MAIN/tools/worktree/worktree.sh" authorize-exception 951 "$FIX2_SHA" node-tests "$FIX2_BR" "selftest 批准基线例外"
run "有基线例外证据后可交付" 0 env -u DSH_WT_ALLOW_SYNTHETIC -u DSH_WT_SYNTHETIC_GATES DSH_WT_MAIN="$FIX2_MAIN" DSH_WT_ROOT="$FIX2_WT_ROOT" DSH_WT_STATE="$FIX2_STATE" DSH_SESSION_ID=selftest-writer PATH="$FIX2/fakebin:$PATH" bash "$FIX2_MAIN/tools/worktree/worktree.sh" deliver

section "#226 旧五门（v1）已交付证据仍可验证"
cd "$CLONE"
# 把本地 develop 同步到夹具的 github/develop（前面各节只在临时克隆内推进过本地/远端）。
git push -q --force "$GITHUB_BARE" develop:refs/heads/develop
git fetch -q github develop
run "创建旧证据兼容任务" 0 bash "$WT" create 960 legacy-one
LEGACY_WT="$DSH_WT_ROOT/issue-960-legacy-one"
git -C "$LEGACY_WT" -c user.email=t@t -c user.name=t commit --allow-empty -qm "legacy change"
LEGACY_SHA="$(git -C "$LEGACY_WT" rev-parse HEAD)"
LEGACY_REPORT="$DSH_WT_STATE/reports/960-legacy-$LEGACY_SHA.md"
python3 - "$LEGACY_REPORT" "$LEGACY_SHA" <<'PYL'
import json,sys
p,sha=sys.argv[1:3]
names=["flutter-analyze","flutter-test","timeline-contract","account-usage","kotlin-usage-panel"]
res={n:{"status":"pass","kind":"executed"} for n in names}
with open(p,"w",encoding="utf-8") as f:
    f.write(f"# 验证报告：feature/legacy-one\n\n- 提交：`{sha}`\n\n<!--GATES {{\"mode\":\"required\",\"results\":{json.dumps(res)}}}-->\n")
PYL
python3 - "$DSH_WT_STATE/tasks/960.json" "$LEGACY_REPORT" "$LEGACY_SHA" <<'PYL'
import json,sys
p,rep,sha=sys.argv[1:4]
d=json.load(open(p,encoding="utf-8"))
d["verification_state"]="passed"; d["status"]="verified"; d["last_verified_sha"]=sha; d["last_report"]=rep
d.pop("last_report_version",None)
json.dump(d,open(p,"w",encoding="utf-8"),ensure_ascii=False,indent=2)
PYL
cd "$LEGACY_WT"
run "旧 v1 五门报告可交付（无版本记录的历史任务）" 0 bash "$WT" deliver
run "登记旧任务 integrate 授权" 0 env DSH_WT_ROLE=integrator bash "$WT" authorize 960 integrate "selftest 旧证据批准"
cd "$CLONE"
(
  cd "$CLONE" || exit 1
  base_tip="$(git rev-parse develop)"
  git merge --no-ff --no-edit feature/legacy-one >/dev/null 2>&1 || exit 1
  git push -q --force "$GITHUB_BARE" develop:refs/heads/develop
  legacy_merge="$(git rev-parse HEAD)"
  git reset --hard -q "$base_tip"
  git fetch -q github develop
  printf '%s' "$legacy_merge" > "$TMP/legacy-merge-sha"
)
LEGACY_MERGE="$(cat "$TMP/legacy-merge-sha")"
run "旧证据任务 integrate 成功（task_has_valid_gate_evidence 接受 v1）" 0 env DSH_WT_ROLE=integrator DSH_WT_TEST_MERGED_PR="778:$LEGACY_SHA:feature/legacy-one:develop:$LEGACY_MERGE" bash "$WT" integrate 960 778

section "结果"
say "通过 $PASS / 失败 $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
