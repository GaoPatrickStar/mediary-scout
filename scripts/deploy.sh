#!/bin/sh
# Reliable, SELF-VERIFYING self-host redeploy: pull latest, rebuild web, restart the
# stack, then PROVE the running container actually serves the pulled commit.
#
# Why this exists (2026-07-04 #88–#98): five deploys in a row silently kept serving OLD
# code — the box ran a stale image for a whole day before anyone noticed. The failure
# was invisible because the usual signals lie: host `git rev-parse HEAD` shows the new
# commit even when the container runs an old image, and watching the image hash is noisy
# (a fresh `--no-cache` build changes the hash purely from build non-determinism). So the
# real fix isn't a cache trick — it's a check: this script compares the RUNNING
# container's stamped commit (BUILD_COMMIT) against HEAD and exits non-zero on mismatch,
# which catches a stale build, a no-op `git pull`, or a container that wasn't recreated.
#
# It also does NOT use `--no-cache` (that throws away the cached `npm ci`, ~minutes):
# GIT_SHA=$(git rev-parse HEAD) is passed as a build arg the Dockerfile uses right before
# `COPY . .`, forcing a fresh source COPY + build per commit while deps stay cached.
#
# Usage (on the host, in the repo dir):   ./scripts/deploy.sh [extra `up` args]
set -eu

# Repo root = the script's parent dir. Plain dirname (no `--`, no `cd --`) for
# portability across /bin/sh implementations (busybox ash, dash, bash).
cd "$(dirname "$0")/.."

# Take the same repository lock the updater's run-update.sh takes, so a one-click update and
# this manual deploy never build/checkout/swap the same repo and compose project at once. The
# lock is a git/docker-ignored file at the repo root; the updater sees the same inode through
# its bind mount, and flock is an inode-level advisory lock the kernel shares across the two.
# The updater only holds it during a normal update, not during its own recovery, so a deploy
# meant to fix a broken state is never blocked. Held via fd 9 for this whole script.
# flock is on Linux hosts (util-linux) and the updater's Alpine image; absent on macOS, where
# `command -v flock` skips it (the deployment box is Linux). Non-blocking: refuse, don't hang.
if command -v flock >/dev/null 2>&1; then
  LOCK=".update.lock"
  [ -e "$LOCK" ] || (umask 000; : > "$LOCK") 2>/dev/null || true
  exec 9>>"$LOCK"
  if ! flock -n 9; then
    echo "==> 一键更新正在进行，请等它结束后再运行本脚本（或在设置→更新里查看进度）。"
    exit 1
  fi
fi

# The updater leaves the deploy folder on a release tag; pull needs a branch.
git symbolic-ref -q HEAD >/dev/null || git checkout main

echo "==> git pull --ff-only"
git pull --ff-only

GIT_SHA="$(git rev-parse HEAD)"
export GIT_SHA

# Worktree hygiene gate (2026-12-20): the image is built from the working tree (`COPY . .`),
# so any uncommitted or untracked file under apps/ or packages/ would be baked into the
# release image. Fail BEFORE building; DEPLOY_ALLOW_DIRTY=1 overrides (warns, continues)
# so an emergency hotfix can never be locked out by this gate.
DIRTY_WORKTREE="$(git status --porcelain -- apps packages || true)"
if [ -n "$DIRTY_WORKTREE" ]; then
  if [ "${DEPLOY_ALLOW_DIRTY:-0}" = "1" ]; then
    echo "==> WARNING: 工作树不干净（DEPLOY_ALLOW_DIRTY=1，继续构建）："
    printf '%s\n' "$DIRTY_WORKTREE" | sed 's/^/    /'
  else
    echo "==> ERROR: 工作树不干净，构建会把未提交文件打进镜像，已中止："
    printf '%s\n' "$DIRTY_WORKTREE" | sed 's/^/    /'
    echo "    请先提交或移走这些改动（独立分支 / git stash -u），或显式设置 DEPLOY_ALLOW_DIRTY=1 跳过本检查。"
    exit 1
  fi
fi

# Approved-SHA gate (2026-12-20): the branch itself can carry unreviewed product code
# (a feature commit pushed to the deploy branch): the worktree is clean and the route
# table is unchanged, so neither earlier gate catches it. `refs/release/approved` marks
# the exact commit signed off for release (advanced by the lead after review); any commit
# in `<approved>..HEAD` that touches NON-test product files under apps/ or packages/
# aborts the deploy. DEPLOY_ALLOW_UNREVIEWED=1 downgrades it to a warning.
APPROVED_SHA="$(git rev-parse -q --verify 'refs/release/approved^{commit}' 2>/dev/null || true)"
if [ -z "$APPROVED_SHA" ]; then
  if [ "${DEPLOY_ALLOW_UNREVIEWED:-0}" = "1" ]; then
    echo "==> WARNING: 未设置 refs/release/approved（DEPLOY_ALLOW_UNREVIEWED=1，跳过已批准 SHA 检查）"
  else
    echo "==> ERROR: 未设置 git ref refs/release/approved，无法确认 HEAD 已通过复审，已中止。"
    echo "    复审签字后由负责人推进：git update-ref refs/release/approved <approved-sha>"
    echo "    （或显式设置 DEPLOY_ALLOW_UNREVIEWED=1 跳过本检查）"
    exit 1
  fi
else
  APPROVED_SHORT="$(git rev-parse --short=12 "$APPROVED_SHA" 2>/dev/null || printf '%s' "$APPROVED_SHA")"
  UNREVIEWED=""
  for c in $(git rev-list "${APPROVED_SHA}..HEAD" -- apps packages 2>/dev/null || true); do
    PROD_FILES="$(git diff-tree --no-commit-id --name-only -r "$c" -- apps packages 2>/dev/null \
      | grep -Ev '(^|/)(tests?|__tests__|fixtures)/|\.(test|spec)\.[cm]?[jt]sx?$' || true)"
    if [ -n "$PROD_FILES" ]; then
      UNREVIEWED="${UNREVIEWED}${c}
"
    fi
  done
  if [ -n "$UNREVIEWED" ]; then
    if [ "${DEPLOY_ALLOW_UNREVIEWED:-0}" = "1" ]; then
      echo "==> WARNING: HEAD 含复审基线之后的产品代码提交（DEPLOY_ALLOW_UNREVIEWED=1，继续构建）："
      for c in $UNREVIEWED; do git log -1 --format='    %h %s' "$c"; done
    else
      echo "==> ERROR: HEAD 含复审基线 refs/release/approved（${APPROVED_SHORT}）之后的产品代码提交，已中止："
      for c in $UNREVIEWED; do git log -1 --format='    %h %s' "$c"; done
      echo "    请先复审并推进 refs/release/approved，或显式设置 DEPLOY_ALLOW_UNREVIEWED=1 跳过本检查。"
      exit 1
    fi
  else
    echo "==> Approved-SHA OK: 复审基线 ${APPROVED_SHORT} 之后无未复审的产品代码改动。"
  fi
fi

echo "==> Building web at commit ${GIT_SHA}"
# compose reads build.args GIT_SHA=${GIT_SHA} from the exported env above — no need to
# pass --build-arg. No --no-cache either: the GIT_SHA cache-bust already forces the
# source COPY + build to re-run, while keeping the (slow) npm ci layer cached.
# Build the updater too: `docker compose up -d` never rebuilds an existing image, and
# one-click updates only replace web (the updater can't swap its own container) — a
# manual deploy is the only way the updater itself gets new code.
docker compose build web updater

# Route-manifest guard (CN family routes incident 2026-12-19): BUILD_COMMIT==HEAD only
# proves the image was built from this commit, NOT that this commit still serves every
# route the previous release served (a branch that never merged a feature line can
# legitimately lack those routes). Snapshot the running container's Next.js route
# manifest, compare it with the freshly built image, and abort BEFORE `up -d` if any
# route would disappear.
ROUTE_MANIFEST="/app/apps/web/.next/app-path-routes-manifest.json"
ROUTES_PREV=""
if docker compose ps --status running --services 2>/dev/null | grep -qx web; then
  ROUTES_PREV="$(docker compose exec -T web node -e "const m=require('$ROUTE_MANIFEST'); console.log(Object.keys(m).join('\n'))" 2>/dev/null || true)"
fi
if [ -n "$ROUTES_PREV" ]; then
  ROUTES_NEW="$(docker compose run --rm --no-deps -T --entrypoint node web -e "const m=require('$ROUTE_MANIFEST'); console.log(Object.keys(m).join('\n'))" 2>/dev/null || true)"
  if [ -n "$ROUTES_NEW" ]; then
    PREV_FILE="$(mktemp)"; NEW_FILE="$(mktemp)"
    printf '%s\n' "$ROUTES_PREV" | sort -u > "$PREV_FILE"
    printf '%s\n' "$ROUTES_NEW" | sort -u > "$NEW_FILE"
    MISSING_ROUTES="$(comm -23 "$PREV_FILE" "$NEW_FILE" || true)"
    rm -f "$PREV_FILE" "$NEW_FILE"
    if [ -n "$MISSING_ROUTES" ]; then
      echo "==> ERROR: 新构建缺少运行中容器已有的路由（route manifest），已中止，未切换容器："
      printf '%s\n' "$MISSING_ROUTES" | sed 's/^/    - /'
      echo "    请确认 HEAD 所在分支已包含全部线上功能线：git branch -a --contains $(git rev-parse HEAD)"
      exit 1
    fi
    echo "==> Route manifest OK: $(printf '%s\n' "$ROUTES_NEW" | wc -l | tr -d ' ') routes, none missing vs running container."
  else
    echo "==> WARNING: could not read route manifest from the freshly built image; skipping route guard."
  fi
fi

echo "==> Starting stack"
docker compose up -d "$@"

# Verify: the running container reports the commit we just built. This is the check
# that host `git rev-parse HEAD` CANNOT give you (a stale image outlives a pulled HEAD).
echo "==> Verifying running container commit"
# Retry rather than a fixed sleep: `up -d` returns before the container is
# exec-able, and slow hosts need longer — a flat `sleep 2` gives false negatives.
RUNNING=""
i=0
while [ "$i" -lt 15 ]; do
  RUNNING="$(docker compose exec -T web cat BUILD_COMMIT 2>/dev/null || true)"
  [ -n "$RUNNING" ] && break
  i=$((i + 1))
  sleep 1
done
[ -n "$RUNNING" ] || RUNNING='<no BUILD_COMMIT — image predates this fix; rebuild once more>'
echo "    expected (HEAD):        ${GIT_SHA}"
echo "    running container:      ${RUNNING}"
if [ "${RUNNING}" = "${GIT_SHA}" ]; then
  echo "==> Verifying application readiness"
  i=0
  READY=0
  while [ "$i" -lt 60 ]; do
    if docker compose exec -T web node -e "fetch('http://127.0.0.1:3000/api/health',{signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
      READY=1
      break
    fi
    i=$((i + 1))
    sleep 1
  done
  if [ "$READY" = "1" ]; then
    echo "==> OK: container serves the freshly built commit and passes the DB-backed health probe."
  else
    echo "==> WARNING: container commit matches HEAD but /api/health never became ready."
    docker compose logs --tail=100 web || true
    exit 1
  fi
else
  echo "==> WARNING: running container commit != HEAD. The build may have been cached"
  echo "    stale, or the container did not recreate. Investigate before trusting it."
  exit 1
fi
