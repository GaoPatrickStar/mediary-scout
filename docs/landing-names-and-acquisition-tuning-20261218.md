# 寻影（Mediary Scout）入库命名与资源获取调优终版方案

> 定稿日期：2026-12-18  
> 适用仓库：`/opt/mediary-scout`  
> 说明：本文件为初版方案与评审版深度复核后的**唯一生效终版**（旧稿与独立评审稿已合并清理）。

---

## 一、总体原则与核心架构

核心目标：**完整、快速获取影视资源，兼顾可验证的高画质播放、123 大容量直链优势与夸克空间/流量保护。**

总体策略：**123 作为默认主盘与容量池；获取与播放均以“经证据确认的画质”优先、等价或未知时 123 优先；普通补缺与已获得画质升级解耦；命名与去重严格服从不破坏索引、不跨盘误伤、不降级已有高画质副本的约束；继续禁止以迁移为目的下载网盘文件后跨盘上传。**

---

## 二、已核实线上基线（截至 2026-12-18）

1. **网盘与排序**：`drive_order = [123网盘, 夸克网盘]`。
   - `123网盘`：剩余约 47.7 TB，Virtual Emby 走 302 直链（零服务器流量）。
   - `夸克网盘`：剩余约 2.44 TB，走 16 MiB 分片流式代理 + 并行预取（消耗服务器流量，外网远程隧道场景默认隐藏）。
2. **搜索源与字幕**：
   - 搜索源：已配置 **PanSou + 海搜（Haisou）** 合并检索（海搜已为《哈哈哈哈哈》《现在就出发》等综艺提供有效合集），**保留双源并集，暂不部署 Prowlarr**（无 PT 站且片单以韩剧/韩国丧尸片、国漫、国内综艺、美国电影为主）。
   - 字幕：已配置 **`assrt`**（本地持久化卷统一落盘，Virtual Emby 自动挂载）。
   - 主模型：`agent-flower/deepseek-v4.1-flash`，已开启 `agent_memory`。
3. **库存与播放现状（已代码核实）**：
   - `virtual-emby.ts` 两处副本排序（目录构建 `890-916` 与起播查询 `1493-1513`）目前均为 `active → drive_order → sizeBytes`，尚未按真实画质排序，且两处代码重复。
   - `episode_copies` 表目前只有 `size_bytes` 和 `quality text` 两列；`runner-v2.ts:504, 561, 638` 写库时均硬编码 `quality: null`，导致 123 大量已入库副本画质字段为空。
   - 夸克真实目录元数据中，《仙逆》为 `3840×1632`（宽银幕裁剪 4K）、《凡人修仙传》为 `3840×2160`，画质分档不可只看单一高度 `>= 2160`。
   - `episode-code.ts:13, 21` 与 `runner-v2.ts:298` 已在工作树修复 `E001 → E01` 数值规范键，但 `runner-v2.ts:299` 跨季 `第N集` 分支仍漏掉 `Number(parts[2])` 归一化，且 `episode-code.ts:44` 未对 `parts[2]` 做 `Number(...)` 归一化（待一并补齐）。

---

## 三、获取、播放与升级三层策略

### 1. 获取层（Acquisition）
- **正确性优先**：先确认作品、季、集、字幕（非国产中字硬门槛）与播放兼容性，再比较候选。
- **画质优先，同档 123 优先**：
  - 有明确证据显示更高画质的可用候选优先；同画质档位或无法确认画质差异时优先 **123 原生分享**。
  - **123 磁力离线**与 **123 分享**区分对待：已落盘的同档 123 始终优先；未完成的磁力离线不是可播放副本，只做有限时间等待，超时即取消未完成任务并回退到可用夸克分享以保完整度，不能无限阻塞。
  - **整包优先的边界**：整包用于降低**同档**资源的转存次数与步数成本，不为了零散单集拆得过碎，也不能用来无视明显更高画质的现成整包或已存在的高画质副本。
  - **品类差异**：电影、真人剧及有真实高画质片源的**国漫**（如《仙逆》《凡人修仙传》）均按真实 4K / HDR10 优先比较；真 4K 稀缺的**日漫**直接取成熟字幕组最佳 1080p，不为追 4K 反复改词加搜。
  - **容量与流量保护**：123 空间大且直链可优先 REMUX / 高码率；新增转存到夸克时优先体积适中的 4K WEB-DL，避开超大整季 REMUX 打爆 2.44 TB（该限制仅作用于新增转存成本，**绝不给已经存在的夸克高画质副本降级**）。
  - 避开蓝光原盘 ISO / BDMV 替代正片；避开无 HDR10 兼容层的纯杜比视界 Profile 5 作为默认源；空间不足、鉴权失效、资源失效均如实上报，**严禁下载后跨盘上传**。

### 2. 播放层（Virtual Emby，与网易爆米花一致）
- **统一排序函数**：抽取单一共享排序函数，供目录构建（`Items` / 详情页）、`PlaybackInfo` 与视频起播（`/Videos/{id}/stream`）全部复用，彻底消除“详情页默认版本与起播版本不一致”。
- **统一排序优先级**：
  1. **可用性与当前访问兼容性**：`active` 网盘优先于冻结盘；外网远程隐藏代理盘或单副本失效时自动回退到可用副本。
  2. **经证据确认的画质档位**：仅在双方均有可信画质元数据时，更高画质排前（如 夸克确认 4K > 123 确认 1080p）；任一方画质未知、无法确认差异时**不盲判高下，维持 `drive_order`（123 优先）**。
  3. **同档网盘顺序**：遵循 `drive_order`（当前 `123` 在前），同档等价 4K 或等价 1080p 默认选 123。
  4. **稳定兜底**：同盘同档再看同片长/可比编码下的码率或文件体积、记录时间。
- **保留手动切换与起播边界**：播放器明确传入 `MediaSourceId` 时无条件尊重用户手动选择；同一次视频字节流中严禁混入另一种编码，回退只发生在起播选源阶段或由播放器重开备用 `MediaSourceId`。

| 已落库可用副本 | 爆米花默认播放源 |
|---|---|
| 123 为 1080p，夸克为已确认高质量 4K | 夸克 |
| 两盘均为等价 4K 或等价 1080p | 123 |
| 123 明显更高画质 | 123 |
| 画质未知，无法确认谁更好 | 维持 123，待补齐元数据后再比较 |
| 夸克画质更高但文件失效或当前访问方式不可播 | 可用的 123 副本 |

### 3. 画质元数据模型（前置条件）
- **落库与改名前保留原始线索**：在入库重命名前，记录原始文件名、候选标题/来源、解析出的分辨率档位、片源类型（REMUX / WEB-DL / WEBRip / HDTV）、HDR/DV 标识、编码与元数据来源/可信度，避免改名成 `标题 SxxEyy.ext` 后永久丢失画质线索。
- **分档规则**：
  - 综合宽、高及宽银幕裁剪判定分辨率（如宽 ≥ 3600 或高 ≥ 2000 归入 4K，兼容 `3840×1632` 与 `3840×2160`），使用网盘原生宽高字段前须核实其代表原文件而非预览转码。
  - 纯人工/营销标题里的“4K”标签仅作低可信度参考，不直接覆盖真实参数；未知画质保持 `unknown`，不当作低画质。
  - 体积大不等于画质高，仅在同片长、同编码/可比片源时作为辅助。
- **不拖慢起播**：元数据收集在入库时与后台异步补全阶段完成，并按 `(storageId, fileId, size/etag)` 持久化缓存；**严禁在起播 Range 请求路径上实时拉取远端媒体头探测**。

### 4. 升级层（二期独立能力，与普通补缺解耦）
- **普通补缺**：仍严格只补所有盘合并后仍缺失的集，不新增同档重复。
- **受控画质升级（二期）**：
  - 仅在有可信证据表明存在更高画质候选时触发，带独立搜索/转存/空间预算上限。
  - 若高画质副本已在库中（如夸克已有），仅调整默认播放排序，不重复转存；若仅在外部发现分享，须走原生转存 + 校验。
  - **新版本验证完成前保留旧版本**；用于升级验证和回退的新旧副本不被“每集只留一份”误删。

---

## 四、入库名称统一处理：完整修复规范

### 1. P0 必修复项
1. **多盘隔离与大小写不敏感**（`sandbox.ts:627-668`、`multi-drive-storage.ts`）：
   - 按 `storageId` 与真实目标目录分桶维护 `usedNamesLower` 与视频↔字幕配对，禁止把 `__multi_season_N__` 的跨盘合并列表当作单一文件系统。
2. **性能、作用域缓存与失败中止**（`sandbox.ts:670-688`、`quark-storage-executor.ts`、`storage-115-executor.ts`）：
   - `QuarkStorageExecutor` 对已校验目录做作用域授权缓存（目录移动/删除/凭据变更时失效），消除 100 集触发 400~500 次 `getFileInfo` 的放大效应；仍保留文件归属校验。
   - 核验各网盘驱动批量改名能力：115 复用 `/files/batch_rename` 分批提交；不支持批量的网盘采用有限并发/小批次。
   - 改名循环捕获鉴权失效、风控/频控或 API 预算耗尽时**立即中止当前批次**，记录 `auditEvent` 并保留**“文件已落盘、命名待补齐”**的事实——绝不因改名失败将整集判定为未获得或触发重复转存。
3. **集号解析加固与防误伤**（`episode-code.ts`、`runner-v2.ts`）：
   - **规范键一致性**：补齐 `episode-code.ts:44` 与 `runner-v2.ts:299` 残留的 `E001 → E01` 数值归一化，确保物理文件名展示格式与数据库索引键严格解耦且映射一致。
   - **明确花絮过滤（不误杀先导/加更）**：过滤明确非剧情花絮（`PV / NCOP / NCED / Trailer / Teaser / Sample / 预告 / 幕后`）；**禁止一刀切黑名单排除「先导」「加更」**（如《哈哈哈哈哈》S01 官方 E01 为先导片），需结合官方目录/季集范围判断。
   - **多集连播保护**：检测 `S01E01-E02` / `S01E01E02` / `E01-E02` 等多集单文件，首期保留原名或复合编号，**严禁截断改成单集 `S01E01`**。
   - **综艺分期保护**：上下期/日期分片/纯享/加更在未确认对应唯一官方集号时保留原名并记待确认，不强行套 `2n-1/2n`。
   - **长篇国漫民间季号映射（受控）**：仅在有明确证据确认绝对集号归属当前官方季（如《吞噬星空》官方 Season 01 下的绝对第 238 集 `S07E238`）时映射为 `S01E238`，绝不对正常分季剧集放宽跨季匹配。
   - **番剧常见命名完善**：剥离版本号 `01v2`、年份剥离加词边界 `(?<!\d)(?:19|20)\d{2}(?!\d)`、增强复杂标题中的 `第N话/話`。

### 2. P1 补齐项
1. **字幕配对与改名对齐**（`sandbox.ts` vs `virtual-emby-subtitles.ts:351-358`）：
   - 先按原 stem（支持 `.` / `_` / `-` / 空格 / `[` / `(` 分隔）、语言标签与版本完成配对，视频改名成功后再同步改名对应字幕；按集号兜底仅限同目录同集版本无歧义场景。
2. **电影统一命名**（`sandbox.ts:1529-1569`）：
   - 在 `flattenMovie()` 或 `deleteFiles` 筛选后，仅对本次获得且确认的唯一非保护主正片及匹配字幕规范为 `标题 (年份).ext`（缺年份为 `标题.ext`）；版本/画质信息保存在元数据中；新旧版本共存时（如换源或升级验证期），**不得因存在 ` (2)` 而自动删旧或覆盖**。
3. **去重后 ` (2)` 安全回正**（`sandbox.ts:1420-1448`）：
   - 仅当普通去重 `deleteFiles` 明确删除了非保护旧副本、且目标目录同集/同片无原名占用、也非换源/升级保护状态时，才将唯一残留的 ` (2)` 回正为规范名。
4. **Prompt 消除矛盾与工程清理**：
   - 更新 `skill.ts:290` 移除过时的 `Keep the ORIGINAL names (never rename)`，明确告知 Agent 改名由系统自动处理。
   - 归档并移除仓库根目录的一次性 `.json` / `.jsonl` 日志文件，避免混入 Docker 镜像或 git 提交。

---

## 五、搜索与 123 异步复制调优

1. **搜索源（PanSou + 海搜并集）**：
   - 保留 PanSou 与海搜并行合并；暂不接入 Prowlarr。
   - 对 PanSou 插件的精简需基于**耗时分位数、实际命中率、有效转存率与题材覆盖**综合评估，不因单次或短期 0 命中误删小众高质量来源。
2. **123 异步复制轮询（`pan123-storage-executor.ts`）**：
   - 将固定 `2500ms × 8` 改为**总截止时间（如 20s deadline）控制的渐进间隔**（如 `600 → 1000 → 1500 → 2000 → 2500ms…`），在缩短秒传等待的同时严格维持原总等待窗口。
   - 整包落地判定不只看“首次出现 1 个视频”，结合任务状态或短间隔文件数/体积稳定性确认落地完整，并校验落库 `fileIds` 非空、集号映射正确且可读。

---

## 六、选源要求定稿与内置提示同步清单

### 1. `account_settings.selection_preference` 定稿（约 265 字，≤ 500 字上限）

> 123为默认主盘和容量池。先保证作品、季集、字幕与播放兼容；可用版本中，证据明确的更高画质优先，同档或无法确认差异时123优先。已有双盘副本按此规则选择默认播放源，保留手动切换。新获取同档优先123原生分享；磁力离线只在有限预算内尝试，未就绪不能阻塞可用夸克源。只补跨盘缺集，不新增同档重复；已有内容仅在确认画质提升后走独立升级，新版验证前保留旧版。整包优先只用于同档获取成本，不覆盖逐集画质选择。电影、真人剧与有真实高质量片源的国漫优先4K/HDR10（避开无兼容层纯DV），真4K稀缺的日漫优先成熟1080p；夸克新增转存优先体积适中版本。避免ISO/BDMV替代正片，禁止以迁移为目的下载后跨盘上传。

### 2. 必须同步修改的 3 处内置提示
1. `packages/workflow/src/selection-preference.ts:152`：移除硬编码的“强制 123 优先于夸克”，改为遵循“证据明确的更高画质优先 + 同档优先偏好盘”。
2. `packages/workflow/src/acquisition-v2/skill.ts:446-456` & `290`：更新多盘规则 1/2/3/7（允许为明确更高画质跨盘、历史主盘在同档优先、升级/验证期例外），并修正 `290` 行过时的原名文案。
3. `packages/workflow/src/acquisition-v2/task-agents.ts:349`：Coverage 段改为遵循 `<selection_preference>` 的画质优先、同档按偏好盘、磁力有限等待不阻塞可用源。

---

## 七、分期实施路线与验收清单

### 一期（核心闭环：命名安全 + 元数据与播放排序 + 选源同步）
1. **入库命名 P0 修复**：多盘隔离 + 大小写不敏感；`episode-code` / `runner-v2` 全部规范键对齐 + 花絮/多集/综艺保护 + `01v2` / `第N话`；夸克目录写作用域缓存 + 鉴权/风控快速中止并保留已落盘事实。
2. **画质元数据与统一播放排序**：`episode_copies` 扩展原始文件名/画质元数据及可信度（Postgres + SQLite 兼容迁移），入库重命名前采集落库；抽取 `virtual-emby.ts` 共享副本排序函数并接入目录、`PlaybackInfo` 与起播三入口。
3. **选源策略同步**：落地新版 `selection_preference` 并同步修改 `selection-preference.ts`、`skill.ts`、`task-agents.ts`。

### 二期（完善体验 + 提速 + 独立升级流）
1. **字幕分隔符对齐、电影主正片命名、去重 `(2)` 安全回正**，以及“命名待补齐”恢复任务。
2. **123 deadline 渐进轮询 + 整包稳定性确认**，以及基于监控数据的 PanSou 插件调优。
3. **独立受控画质升级任务流**（含预算控制、新版校验与旧版安全保留/清理）+ 可选后台异步媒体头探测缓存。

### 强制验收用例
- **播放与排序**：123 1080p + 夸克已确认 4K → 默认选夸克；两盘同档（同 4K / 同 1080p）→ 默认选 123；画质未知 → 维持 123 不误判；手动指定 `MediaSourceId` 生效；更高画质源失效或当前访问方式不可播 → 自动回退可用副本；目录详情与实际起播选择一致。
- **命名与索引**：跨盘同季不互相撞名或错配字幕；`E001` 与 `E01` 规范键一致且 `fileIds` 非空；`PV01/SP01` 不误改成 `E01`；`S01E01-E02` 不被截断成 `E01`；《哈哈哈哈哈》类官方先导集不被黑名单误丢；`01v2` 可识别；字幕改名后 Virtual Emby 正常配对；鉴权/风控失败立即停止改名批次且保留已落盘事实；禁止下载后跨盘上传。
- **构建与部署**：按变更模块运行针对性测试 + 全量 `npm test` + `npm run typecheck` + `npm run build:workflow` → 重建并实际验证运行中 `mediary-scout-web-1` 容器行为 → 归档清理根目录临时日志并规范提交 git。

---

## 八、取消订阅联动删除网盘资源设计方案

### 1. 代码核实现状与前置痛点
1. **六盘底层能力已齐全**：统一接口 `StorageExecutor`（`packages/workflow/src/ports.ts:106-112`）已定义 `removeDirectory` / `deleteFiles`，115（`/rb/delete`）、夸克 & UC（`/1/clouddrive/file/delete`, `action_type: 2`，异步轮询）、123（`/file/trash`，JSON 数值 `FileId`）、天翼（`createBatchTask.action` `type=DELETE`，异步轮询）、光鸭（`/nd.bizuserres.s/v1/file/delete_file`）全部已实现并内置写作用域与受保护根目录护栏。
2. **既有取消追踪路径纯删 DB、不碰网盘**：`UntrackButton` → `untrackTitleAction` → `untrackTrackedTitle` → `repo.untrackTitle` 刻意未调用网盘删除，用户释放空间（尤其是仅 2.44 TB 的夸克）只能手动进网盘逐个清理。
3. **核实出的三处关键技术约束（落地前必须正面处理）**：
   - **`episode_copies` 未随取消追踪清理**：`postgres.ts:980-1007`（及 SQLite/InMemory 同类实现）的 `teardownSeasonScoped` 仅删除 `episode_states` / `tracked_seasons` / `media_titles`，**未清理 `episode_copies`**。在多盘场景下，单盘取消追踪后若另一盘仍追踪该季，`domain.ts:1073-1095` 的 `buildCrossDriveEpisodeOwnership` 会把残留 `episode_copies` 重新折叠进统一视图造成“僵尸副本复活”；若同时删了网盘文件，重新追踪还会命中失效 `file_ids`。
   - **`tracked_seasons.storageDirectoryId` 不可作为唯一删除依据**：线上核实 24 条 `tracked_seasons` 中有 12 条 `storageDirectoryId` 为空（多盘并发/镜像场景常见），必须支持自顶向下按目录规范重新定位。
   - **派生作用域约束（123 / 光鸭 / 天翼）**：这三家驱动无父目录回溯接口，`assertWithinWriteScope` 依赖本实例通过 `listChildDirectories` / `listSubdirectories` 从 `movies_cid` / `tv_cid` / `anime_cid` 自顶向下发现并注册 `derivedScopeIds`；直接拿 DB 中的 `storageDirectoryId` 调 `removeDirectory` 会触发 `WRITE_SCOPE_VIOLATION`。

### 2. 交互边界与多盘范围控制（默认安全）
1. **显式 Opt-in 二次确认**：
   - 在 `UntrackButton` 的二次确认区新增默认**不勾选**的复选框：`同时删除网盘对应文件`。
   - 保持默认行为与现状完全兼容（不勾选 = 仅取消追踪、保留网盘文件）；勾选后确认按钮切换为高危警示文案（如「确认取消并删除网盘文件」），并提示“文件将移入网盘回收站，部分网盘需手动清空回收站后才释放配额”。
2. **清晰呈现受影响网盘与粒度**：
   - **单盘工作区（`/w/<storageId>`）**：严格锁死当前网盘（后端强制以 `scope.connectedStorageId` 为准，忽略前端越权传入的其他 `storageId`），确认区明确提示“仅影响：<当前网盘名>”。
   - **统一视图（`/`）**：展示该作品/该季实际存在追踪记录或副本的所有网盘及集数（标注已冻结/离线盘）；当存在多盘时，支持按勾选的目标网盘执行（例如仅清理夸克副本以释放空间、保留 123 盘追踪与资源），避免全盘连坐误删。
   - 明确展示删除粒度：**电影 / 整部剧集或动漫** 删除作品目录，**单季取消** 仅删除对应 `Season NN` 目录。
3. **接口签名扩展**：
   - `untrackTitleAction` 与 `untrackTrackedTitle` 扩展可选入参：`deleteCloudFiles?: boolean`（默认 `false`）、`targetStorageIds?: string[]`（经当前账号与工作区 scope 校验白名单化）；Demo 模式继续由 `assertNotDemo()` 硬拦截。

### 3. 核心删除逻辑与并发顺序（防回魂、防误删、可自愈）

#### 步骤 1：强前置并发闸门（In-flight Guard）
- 在事务锁 `lockWorkflowTitle` 下检查目标作品/季在目标网盘上的活跃任务：
  - 维持原有拦截：任意 `running` 主流程任务或活跃（`queued`/`running`）`replace_request` → 返回 `in_flight`，**库与盘均不动**。
  - **联动删盘额外收紧**：当 `deleteCloudFiles === true` 时，**同步拦截正在运行的 `staging_recovery`**（防止恢复任务正在移动 `staging-*` 文件时与目录删除并发竞争）。

#### 步骤 2：事务内采快照 + 原子取消追踪 + 补齐索引/缓存清理
> **顺序原则：先原子提交 DB 取消追踪，再逐盘执行云端删除。**  
> 原因：① 云端删除（尤其夸克/天翼异步任务轮询）耗时数秒至十余秒，先提交 DB 取消可彻底阻断后台巡检、队列 worker 或新换源任务在删盘窗口内并发写入；② 若多盘中部分网盘删除失败或 HTTP 超时，绝不会出现“文件已删但 DB 仍在追踪，下次巡检又把删掉的片重新抓回来”的回魂事故。

1. **采集删除快照（事务内只读提取）**：记录 `mediaTitle`（`title`、`year`、`tmdbId`、`type`）、待删季的 `seasonNumber` 与 `storageDirectoryId`、目标盘在 `episode_copies` 中登记的 `file_ids`，以及实际涉及的 `storageId` 集合（取 `tracked_seasons.connected_storage_id` 与账号名下 `episode_copies.storage_id` 的并集）。
2. **原子撤销与拆表（Postgres / SQLite / InMemory 三端对齐）**：
   - 删除目标季的 `queued` 及历史 `workflow_runs` 与子表、`episode_states`、`tracked_seasons`、撤回 `pending` 的 `user_messages` 与 `pending_replacements`、无任何兄弟季时删 `media_titles`。
   - **补齐 `episode_copies` 清理**：在目标 `(tracked_season_id, storage_id)` 范围内同步删除 `episode_copies`（不仅在 `deleteCloudFiles === true` 时，单盘取消追踪同样应清理该盘对应的 `episode_copies`，彻底消除统一视图僵尸副本复活与重追踪索引污染）。
   - **共享本地资源按跨盘归属判定**：仅当目标作品/季在**该账号所有网盘**上均不再被追踪时，清理对应的 `local_subtitles`（DB 记录及 `MEDIA_TRACK_DATA_DIR` 下确认无其他引用且路径在安全目录内的字幕文件）；只要仍有其他网盘在追踪，保留共享字幕与播放进度。
3. **立即失效内存缓存**：调用 `catalogCache.invalidate(accountId)`，并清理对应目录/文件的 `directoryTreeCache` 与 `downloadLinkCache`，确保 Virtual Emby / 网易爆米花立即可见最新目录。

#### 步骤 3：逐盘自顶向下定位与安全删除（Top-Down Scoped Resolution）
对快照中的每个目标 `connected_storage` 串行或有限并发执行（单盘异常彼此隔离）：
1. **冻结/断连盘保护**：若 `status !== "active"` 或凭据缺失，直接跳过并记 `skipped_frozen`，不阻断其余网盘清理。
2. **构建受保护执行器**：经 `createExecutorForBrand` 构造执行器（`scopeCids = [rootCid, moviesCid, tvCid, animeCid]`），`protectedDirectoryIds` 强制包含账号根目录与全部 `scopeCids`，外层包 `DrivePace` 遵循网盘限速节拍（如 123 限流）。
3. **自顶向下步行解析作品目录（禁止盲信 DB ID）**：
   - 电影查 `[moviesCid]`；剧集/动漫先查主分类（`animeCid` 或 `tvCid`），未命中时**仅允许按精确 `{tmdb-N}`** 在另一分类（`tvCid`/`animeCid`）补查一次（兼容历史分类调整）。
   - 对分类父目录调用 `executor.listChildDirectories(categoryCid)`，同步完成物理路径校验与 **123/光鸭/天翼 `derivedScopeIds` 注册**。
   - **作品目录匹配红线**：
     - **首选精确匹配 `{tmdb-<tmdbId>}` 后缀**（权威身份，无同名歧义）。
     - **历史旧目录 `片名 (年份)`（无 `{tmdb-N}`）严格二次验证**：仅当其目录 ID 等于快照 `storageDirectoryId`，或其子目录/文件树命中快照中的 `storageDirectoryId` / `episode_copies.file_ids`，且数据库中无其他仍在追踪的作品指向该目录时，才允许删除；否则标记 `skipped_unverified_legacy` 并拒绝盲删，防止误伤同名作品或用户自建目录。
     - 若云端已找不到对应目录，按幂等成功记为 `already_absent`。
4. **按取消粒度执行目录删除**：
   - **电影 / 整部剧集或动漫（`seasonNumber === undefined`）**：复核 `showDir.id` 非受保护/分类根目录后，调用 `executor.removeDirectory(showDir.id)` 整目录移入回收站（同步带走其下残留的 `staging-*` 子目录）。
   - **单季（`seasonNumber` 指定）**：
     - 对 `showDir.id` 调用 `executor.listChildDirectories(showDir.id)`（完成子目录作用域注册），优先匹配标准名 `Season ${String(seasonNumber).padStart(2, "0")}`；若未命中，仅当快照 `storageDirectoryId` 确为 `showDir` 的直接子目录且不属于其他季目录名时才允许匹配。
     - 调用 `executor.removeDirectory(seasonDir.id)` 删除该季目录。
     - **空父目录安全收尾**：若本盘已无该作品任何其他追踪季，分别调用 `executor.listTree({ directoryId: showDir.id, maxDepth: 1 })` 与 `executor.listChildDirectories(showDir.id)`，**仅在确认文件数与子目录数均为 0（完全空壳）** 时再 `removeDirectory(showDir.id)`，绝不误删用户手动放在作品目录下的其他季或文件。
5. **错误分类、审计与容量刷新**：
   - 单盘遇鉴权错误（401 / Cookie 失效）时按既有机制标记/提示网盘冻结；网络超时或异步任务失败记录脱敏错误摘要（严禁打印 Cookie/Token），不抛出中断其余网盘。
   - 返回逐盘结构化结果 `perDrive: Array<{ storageId, provider, label, outcome: "deleted" | "already_absent" | "skipped_frozen" | "skipped_unverified_legacy" | "failed", targetPath?, error? }>`，前端汇总展示：
     - 全成功：提示已取消追踪并清理网盘目录（移入回收站）；
     - 部分失败/跳过：明确指出“已取消追踪（巡检不会再抓回），以下网盘目录需手动检查/清理：<网盘名 + 原因 + 预期路径>”。
   - 清理结束后异步失效对应网盘的 `drive_space_cache`，便于设置页刷新剩余容量。

### 4. 纳入实施路线与验收用例
- **排期归属**：纳入**二期**独立交付项（其中 `teardownSeasonScoped` 补齐 `episode_copies` 清理建议在一期或随本功能优先合入，消除既有僵尸副本隐患）。
- **强制验收用例**：
  - **默认安全**：未勾选“同时删除网盘对应文件”时，不触发任何网盘写/删 API，行为与现状完全一致。
  - **多盘与作用域隔离**：单盘工作区 `/w/<quark>` 勾选删除只清夸克、123 副本与 `episode_copies` 完整保留且不复活僵尸夸克副本；统一视图可仅清指定网盘（如清夸克留 123）；123/光鸭/天翼经自顶向下 `listChildDirectories` 注册 `derivedScopeIds` 后删除成功且不触发 `WRITE_SCOPE_VIOLATION`；尝试删 `rootCid` / 分类根目录被硬拦截。
  - **粒度与边界**：单季删除仅删 `Season NN`，保留其余季目录；删完最后一季后仅当父目录完全为空才清理空壳，父目录含手工文件时保留；无 `{tmdb-N}` 的未验证旧目录标记 `skipped_unverified_legacy` 不盲删；目录已被用户手动删除时返回 `already_absent` 幂等成功。
  - **并发与容错**：存在 `running` 获取、`replace_request` 或 `staging_recovery` 时返回 `in_flight` 且库盘均不变；多盘删除中一盘冻结/401/超时时其余盘继续完成并返回清晰逐盘报告；删后巡检不回魂、Virtual Emby 目录缓存立即刷新。
