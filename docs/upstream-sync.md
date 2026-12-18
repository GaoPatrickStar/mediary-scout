# 同步官方最新改动（fork 模式操作手册）

这份文档只讲一件事：**官方（fancydirty/mediary-scout）发新版后，怎么把它的改动合并到我们这台机器上**。
绑定账号、为什么用 fork、一键更新的坑，见 [github-fork.md](github-fork.md)。

---

## 1. 当前仓库形态（一句话看懂）

```
origin    https://github.com/GaoPatrickStar/mediary-scout.git   ← 你的 fork，可推送（真源）
upstream  https://github.com/fancydirty/mediary-scout.git        ← 官方，只读参考
```

- 本地分支 `main` 跟踪 `origin/main`（你的 fork）。
- 本地 vs 官方的差异 = 我们自己的提交 + 上游还没有的新提交：

```sh
git log --oneline upstream/main..HEAD     # 我们比官方多的提交（我们的修复）
git log --oneline HEAD..upstream/main     # 官方比我们多的提交（待合入的新功能）
```

- 本仓库**没有任何标签**（`git tag -l` 为空），且 `.git/shallow` 已删除（完整历史，rebase 才能正常工作）。

---

## 2. 标准流程：一条一条照着做

### 第 1 步：看官方有没有新东西

```sh
cd /opt/mediary-scout
git fetch upstream main
git log --oneline HEAD..upstream/main
```

- 输出为空 → 已经是最新，什么都不用做。
- 有输出 → 继续。

（只想知道官方最新发布标签是哪个：`gh release list -R fancydirty/mediary-scout --limit 3`）

### 第 2 步：让工作区干净

同步脚本会拒绝在“有未提交的已跟踪改动”时运行（退出码 30），因为 rebase 会把半成品带到新代码上。

```sh
git status --short --untracked-files=no
```

- 有输出 → 先 `git add -A && git commit -m "..."`，或临时 `git stash push -m wip`。
- 未跟踪文件（`??` 开头）不影响，脚本只检查已跟踪文件。

### 第 3 步：跑同步脚本

```sh
./scripts/sync-upstream.sh
```

它按顺序做四件事，任何一步失败都会停下：

| 步骤 | 失败退出码 | 含义与处理 |
|---|---|---|
| 检查工作区 / 分支 | 30 | 有未提交的已跟踪改动 → 回到第 2 步 |
| | 31 | 处于 detached HEAD（多半是一键更新留下的标签检出）→ `git checkout main` |
| `git fetch upstream main --force` | — | **故意不带 `--tags`**，见第 6 节 |
| `git rebase upstream/main` | 32 | 有冲突 → 见第 4 节 |
| `npm run typecheck` | 非 0 | 类型不过，别部署；多半是上游改了接口 |
| `npm test` | 非 0 | 测试不过；看失败的具体文件 |

全过之后脚本只打印新的 HEAD，**不会自动部署**（避免“改完就上线”这种不可控动作）。

### 第 4 步：有冲突怎么办（退出码 32）

```sh
git status                 # 看哪些文件冲突（both modified）
# 用手工改好冲突文件，删掉 <<<<<<< ======= >>>>>>> 标记
git add <解决好的文件>
git rebase --continue      # 继续，可能还有下一个提交要重放
```

想整体放弃、回到同步前：

```sh
git rebase --abort
```

**强烈建议开启冲突自动复用**，同一个冲突以后自动套用上次的解法：

```sh
git config rerere.enabled true
```

可能撞车的文件（经验）：`packages/workflow/src/quark-cookie-client.ts`（我们改过 `listItems`）、
`packages/workflow/src/virtual-emby.ts`、`apps/web/lib/virtual-emby-proxy.ts`。
多数我们的改动是“新增方法 / 新增文件”，冲突面很小。

### 第 5 步：推到自己的 fork

rebase 会改写本地提交的哈希，所以这条推送需要 `--force-with-lease`（**不要用裸 `--force`**：
`--force-with-lease` 会在别人（或另一个 agent 会话）动过远端时拒绝覆盖）：

```sh
git push --force-with-lease origin main
```

### 第 6 步：部署并验证

```sh
./scripts/deploy.sh
```

`deploy.sh` 会：切到 `main` → `git pull --ff-only` → `docker compose build web updater` →
`docker compose up -d` → **比对容器内 `/app/BUILD_COMMIT` 与 `HEAD`**，不一致直接报错退出。
它还会打 `.update.lock` 锁，和一键更新互斥，不会同时构建。

部署后想手工确认：

```sh
docker compose exec -T web cat /app/BUILD_COMMIT     # 应等于 git rev-parse HEAD
```

> 注意：`deploy.sh` 里那次 `git pull --ff-only` 在 fork 模式下通常是空操作
> （本地 main 就是我们刚推到 fork 的同一个提交），不会把改动冲掉。

### 第 7 步（可选）：一条命令搞定第 3 + 6 步

```sh
./scripts/sync-upstream.sh --deploy
```

校验通过后直接执行 `./scripts/deploy.sh`；校验不过则不部署。

---

## 3. 流程图

```
官方有新提交
   │
   ├─ git fetch upstream main && git log HEAD..upstream/main
   │
   ├─ git status --porcelain -uno   → 脏？→ commit / stash（否则 exit 30）
   │
   ├─ ./scripts/sync-upstream.sh
   │        ├─ rebase 冲突 → 手工解决 → git rebase --continue（或 --abort）
   │        ├─ typecheck 失败 → 修代码 / 先别部署
   │        └─ npm test 失败 → 看失败文件
   │
   ├─ git push --force-with-lease origin main      （备份到 fork）
   │
   └─ ./scripts/deploy.sh                          （构建 + 自校验 BUILD_COMMIT）
```

---

## 4. 为什么用 rebase，不用 merge

| | rebase（本仓库采用） | merge |
|---|---|---|
| 历史 | 线性，我们的提交浮在最新官方之上，好读、好 `git log` | 每同步一次多一个魔数合并提交 |
| 以后想给官方提 PR | 直接 `git format-patch` 就是干净补丁 | 补丁里会夹带 merge 结构和无关提交 |
| 冲突 | 每个本地提交都要重放一次，可能多次遇到 | 只解一次 |
| 推送 | 必须 `--force-with-lease` | 普通 `git push` 即可 |

**什么时候改用 merge**：如果某次官方改动让我们本地提交大面积冲突、解起来比重写还麻烦，
可以直接：

```sh
git merge upstream/main      # 解一次冲突，然后 git push origin main（不用 force）
```

代价是历史里多一个合并提交，且以后提 PR 不方便。两种方式都能正常工作，rebase 是默认选择。

---

## 5. 出问题怎么回滚

| 症状 | 处理 |
|---|---|
| rebase 中途想放弃 | `git rebase --abort`（回到同步前的 HEAD） |
| 已经同步完，想退回同步前 | `git reflog` 找到同步前那条 → `git reset --hard <哈希>` → 重新 `./scripts/deploy.sh` |
| 部署后行为不对，想退镜像 | `docker images \| grep mediary-scout` 里取 `:before-xxx` 那种标签，`docker compose up -d --no-build` 前先 retag；或直接 `git reset --hard` 回上一个好提交再 `./scripts/deploy.sh` |
| 同步后发现 `git describe` 之类怪 | 本仓库没有标签，属预期（见第 6 节） |

镜像回滚（示例，先看有哪些标签）：

```sh
docker images --format '{{.Repository}}:{{.Tag}}' | grep mediary-scout
```

---

## 6. 一键更新（网页“设置 → 更新”）为什么不能点

这不是 bug，是我们主动关掉的，原因必须记住：

1. 网页里的版本列表来自**硬编码**的官方仓库（`apps/web/lib/release-feed-server.ts:4`，
   `const REPO = "fancydirty/mediary-scout"`，没有环境变量能换）。
2. 更新脚本最终执行 `git checkout refs/tags/$TAG`（`updater/run-update.sh:440`）——
   检出的是**官方标签**，那个提交里没有我们的修复，等于静默回滚我们的所有改动。

所以本仓库**一个标签都没有**。结果：点「立即更新」会走到 `==> FETCH_FAILED`（退出码 70）
并放弃 —— fetch 拿了标签列表但 `rev-parse refs/tags/$TAG` 查不到，**在 checkout 之前**就退出了，
不会改工作区、不会替换容器。副作用只是界面可能一直显示“有新版”徽标，点下去报失败，属预期。

所以：
- **不要点网页的一键更新**，用 `./scripts/sync-upstream.sh`。
- 自动更新也从未开启（`app_settings` 表里没有 `auto_update_enabled` 这个键，
  代码默认视为关闭），不会半夜自己跑。**建议保持关闭**。

### 如果你确实想恢复一键更新

把官方标签同名推到 fork，并让它**指向包含我们修复的提交**：

```sh
git tag -f v2026.11.29 <我们希望一键更新后部署到的 commit>
git push origin refs/tags/v2026.11.29
```

顺序很重要：先确认那个 commit 确实带着我们的修复（`git log --oneline -1 <commit>`），
再打标签。标签一旦存在于 fork，一键更新就会去 checkout 它。
每次同步完想继续用一键更新，都得重新把新标签指到新的 HEAD。

---

## 7. 同步后可能要额外做的检查

| 情况 | 检查 |
|---|---|
| 官方改了 `package-lock.json`（`git diff --name-only ORIG_HEAD HEAD \| grep lock`） | 本地开发时先 `npm ci`；部署不受影响（Docker 内自己跑 `npm ci`） |
| 官方改了 `docker-compose.yml` / `Dockerfile` | 注意 `docker-compose.override.yml`（本机端口绑定改成 127.0.0.1）是否还兼容 |
| 官方加了 DB 列/表 | `postgres.ts` 里有大量 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`，会自动迁移；部署后看 `docker compose logs web` 有无迁移报错 |
| 官方改了 `deploy/pansou.channels.env` | 我们加了 `gying` 插件，可能冲突，合并时两个都保留 |
| 同步后 `npm test` 里 `virtual-emby*.test.ts` 失败 | 我们改过媒体库结构（新增“综艺”库），官方改同一区域时最容易撞，优先看这几条 |

---

## 8. 把修复提回官方（可选，治本）

我们现在的差异如果确认是上游 bug，可以提 PR，合入后本地差异归零、同步变纯 fast-forward：

```sh
git format-patch upstream/main..HEAD --stdout > /tmp/our-fixes.patch
gh pr create --repo fancydirty/mediary-scout --title "fix: ..." --body "..."
```

（`gh` 已账户级授权，`gh pr create` 直接可用。）

---

## 9. 速查表

```sh
# 有没有新版
git fetch upstream main && git log --oneline HEAD..upstream/main

# 同步（不部署）
./scripts/sync-upstream.sh

# 同步 + 部署
./scripts/sync-upstream.sh --deploy

# 冲突放弃 / 继续
git rebase --abort / git rebase --continue

# 推到 fork（rebase 后必须 force-with-lease）
git push --force-with-lease origin main

# 部署并自校验
./scripts/deploy.sh

# 校验部署真的生效
docker compose exec -T web cat /app/BUILD_COMMIT && git rev-parse HEAD
```
