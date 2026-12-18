#!/bin/sh
# 把官方仓库（upstream）的新提交合并进当前分支（fork 模式）。
#
# 用法：
#   ./scripts/sync-upstream.sh            # 只同步 + 校验，不部署
#   ./scripts/sync-upstream.sh --deploy    # 校验通过后再 ./scripts/deploy.sh
#
# 为什么不用网页的一键更新：见 docs/github-fork.md —— 它会 checkout 官方标签，
# 绕过 fork 上的本地提交。本脚本走 rebase，把本地提交重放到最新官方代码之上。
set -eu

cd "$(dirname "$0")/.."

DEPLOY=0
[ "${1:-}" = "--deploy" ] && DEPLOY=1

# 需要 upstream 远程（只读参考官方仓库）
if ! git remote get-url upstream >/dev/null 2>&1; then
  echo "==> 缺少 upstream 远程，请先执行："
  echo "    git remote add upstream https://github.com/fancydirty/mediary-scout.git"
  exit 1
fi

# 工作区必须是干净的，否则 rebase 会带着半成品到处跑
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "==> 工作区有未提交的已跟踪改动，请先 commit 或 stash："
  git status --short --untracked-files=no
  exit 30
fi

BRANCH="$(git symbolic-ref --short HEAD 2>/dev/null || true)"
if [ -z "$BRANCH" ]; then
  echo "==> 当前不在分支上（detached HEAD，可能是一键更新留下的标签检出）"
  echo "    请先执行：git checkout main"
  exit 31
fi

echo "==> Fetching upstream"
# 故意不加 --tags：一旦本地出现官方标签，网页「一键更新」就能 rev-parse 到它并
# checkout 官方标签，静默丢掉这个分支上的修复（见 docs/github-fork.md）。
git fetch upstream main --force

echo "==> Rebasing ${BRANCH} onto upstream/main"
if ! git rebase upstream/main; then
  echo "==> 有冲突。解决后执行 git rebase --continue；想放弃执行 git rebase --abort"
  exit 32
fi

echo "==> Typecheck"
npm run typecheck

echo "==> Tests"
npm test

echo "==> 校验通过。当前 HEAD：$(git rev-parse --short HEAD)"
if [ "$DEPLOY" = 1 ]; then
  echo "==> 部署"
  ./scripts/deploy.sh
else
  echo "==> 还没部署。确认无误后执行：./scripts/deploy.sh"
fi
