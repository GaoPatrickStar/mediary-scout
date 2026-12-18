# 用自己的 GitHub 账号托管巡影（fork 模式）

本项目当前的工作副本已经绑定到个人 GitHub 账号，`origin` 是个人 fork，`upstream` 是官方仓库。
这份文档记录「怎么绑的」和「以后官方发新版怎么合并」。

- fork：`https://github.com/<你的账号>/mediary-scout`（`origin`，可推送）
- 官方：`https://github.com/fancydirty/mediary-scout`（`upstream`，只读参考）
- 凭证：GitHub CLI 账户级授权（`~/.config/gh/hosts.yml`），同时配好 git credential helper，
  任何仓库的 `git push` / `gh repo create` 都不用再单独授权。

```sh
gh auth status          # 看当前账号
git remote -v           # origin=fork, upstream=官方
```

## 日常：本地改动提交到自己的 fork

```sh
git status --short
git add -A && git commit -m "fix: ..."
git push                # 推到 origin（自己的 fork）
```

## 官方发新版了怎么合并

完整操作手册见 [upstream-sync.md](upstream-sync.md)。速览：

```sh
./scripts/sync-upstream.sh          # fetch upstream → rebase → 类型检查 + 测试
./scripts/sync-upstream.sh --deploy # 上面全过之后再执行 ./scripts/deploy.sh
```

脚本失败会自动停下，不会把半成品拿去部署。
rebase 冲突时脚本退出（退出码 32）并保留冲突现场：手工解决后 `git rebase --continue`，
想放弃执行 `git rebase --abort`。

建议开启冲突自动复用，同一个冲突以后自动套用上次的解法：

```sh
git config rerere.enabled true
```

## 重要：不要用网页上的一键更新

一键更新（设置 → 更新）走的是 `updater/run-update.sh`：

1. `git fetch --tags --force origin`
2. `git checkout refs/tags/$TAG` —— TAG 来自网页列表，列表的仓库名在
   `apps/web/lib/release-feed-server.ts` 里硬编码为官方仓库。

也就是说它 checkout 的是**官方标签**，会绕过 fork 上的提交，让本地修复静默失效。
为了让这种情况不可能发生，fork 上没有推送任何标签（本仓库 `.git` 里也没有标签），
所以一键更新会停在 `==> FETCH_FAILED`（退出码 70）后放弃，不会 checkout 任何东西、
也不会替换正在运行的容器。

**如果你希望一键更新继续可用**，把官方标签同名推到 fork，并指向已包含本地修复的提交即可：

```sh
git tag -f v2026.11.29 <本地含修复的 commit>
git push origin refs/tags/v2026.11.29
```

（注意：标签一旦存在于 fork 或本地，一键更新就会去 checkout 它，务必确认它指向的提交带着你的修复。）

## 部署

```sh
./scripts/deploy.sh          # 构建 web + updater，重启，并校验容器内 BUILD_COMMIT == HEAD
```

`deploy.sh` 会在有分支时切到 `main` 再 `git pull --ff-only`；fork 模式下这条 pull
通常已经是空操作（本地 main 就是最新），不会把改动冲掉。
