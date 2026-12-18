# 家庭账号库表与 API 契约 v1.0（冻结稿）

负责人：开心超人。用户已确认 Q1、Q2 修订版、Q2.1、Q3、Q4、Q5。冻结范围为本文、同目录 OpenAPI JSON、`migrations/family-v1/`。本稿供甜心超人接入与小心超人静态审查；不代表实现、测试或镜像准出通过。禁止静默更改路由、字段、类型或状态码；变更必须同步前端、QA 并升版本。

## 1. 已裁决边界
- 一个成员首版归属一个站主；授权单位为一条真实网盘绑定，不是媒体分类、目录或单片。关系键 `(ownerId, storageId, memberId)`，一条授权覆盖该网盘在当前访问环境中可见的已入库可播放内容；不自动扩大原有远程网盘可见性。
- 成员仅查询、播放并维护本人进度，不读凭据、不转授权、不管理网盘或源文件。播放并发不限。
- 撤销提交后新媒体查询、取流及进度写入拒绝；服务端可控代理流主动终止。已交付网盘直链可能仍可访问，**实际失效时间由网盘决定**；客户端缓冲、已下载内容无法收回。
- 进度归认证观看者，存量不复制、归属不明不向成员暴露；撤销不删历史，重新授权后可续播。
- 首版不引入 Redis，不新增生产配置变量；已有 `MEDIA_TRACK_MULTI_USER=1` 显式运行时注入。家庭成员身份以关系表判断，不新增 `MEDIA_TRACK_FAMILY_MODE`，不以 groupId 代替授权。已有独立多用户的自注册保留，但不自动加入家庭或获得共享。

## 2. 类型与认证
OpenAPI 3.1 JSON 是传输 Schema。所有 JSON 对象严格拒绝未声明字段，body 上限 16 KiB。标识符原值保留，不自动修复；内部账号与网盘 ID 为 1–128 字符 `[A-Za-z0-9_-]`，新增 grantId/operationId 使用 UUID。时间为 UTC ISO 8601。
`grantVersion`、`expectedGrantVersion`、`targetGrantVersion`、`committedGrantVersion`、操作响应 `grantVersion` 为正整数十进制**字符串**，正则 `[1-9][0-9]{0,18}` 且数值不超过 `9223372036854775807`；不存在的版本为 null，不用 0。数据库 BIGINT；SQLite INTEGER 64 位。Node 以 bigint 操作，不得 JSON.stringify(bigint) 或转 Number。到顶拒绝变化并返回 GRANT_VERSION_EXHAUSTED，不溢出或归零。
家庭 Web API 使用签名 `mt_session` Cookie，逐请求验证会话、有效期、账号启用状态。成员只查本人，拥有者只管理自己的家庭关系与网盘。写请求要求 same-origin Origin（或受支持站点 origin）与 `application/json`，不信任转发头绕过 CSRF；内部调用需走明确的认证上下文。未经认证 401；全局非拥有者管理动作 403；跨租户目标/不存在目标统一 404。查询及错误响应均 `Cache-Control: private, no-store`，不生成可复用 ETag；前端 `cache: "no-store"`。

## 3. 数据模型与兼容
迁移新增 accounts.is_disabled（默认 false）、family_memberships、family_share_grants、family_share_operations、family_schema_migrations。保留 accounts、sessions、connected_storages、playback_progress 旧数据及 ID；不搬移片库和网盘归属。
- memberships：member_account_id 主键，owner_account_id；限制自身关联、成员多家庭与非站主转授权。成员创建与关系插入同事务，不能复用有自动登录副作用的 registerAccount。
- grants：稳定 UUID 主键；owner/storage/member 不变；active/revoked；grant_version 初始 1；唯一关系键；复合外键保证网盘确属拥有者、成员确属该家庭；RESTRICT 阻止绕过授权墓碑删除。
- operations：按操作者、操作类型、Idempotency-Key 唯一，绑定 SHA-256 规范化请求摘要；只存终态 committed/not_committed，unknown/pending 是读取时未能确认的传输状态，不伪造持久终态。保留目标和提交版本、changed、错误码、完成时间。密码/Token/请求头不落操作表；创建成员摘要使用密码的 HMAC 而非可离线枚举的裸密码 SHA。
- 首版不提供物理删除成员/授权/操作的 API，不自动清墓碑。网盘解绑或账号硬删除遇关系外键拒绝，不偷偷级联删除或清进度；后续生命周期调整需产品裁决。
- PostgreSQL 可重跑 up/down，事务中 lock_timeout=1s、statement_timeout=10s，拿不到短锁即回滚。SQLite 由 apply.mjs 版本表事务守卫重复执行，foreign_keys=ON、busy_timeout=1000、BEGIN IMMEDIATE；要求 SQLite >=3.35 支持 DROP COLUMN。回退脚本会移除新增授权/操作数据，先归档且停用新功能；保留原进度/账号/片库，不反向覆盖生产备份。任何迁移执行需后续单独授权，本轮仅写脚本。

## 4. 路由表（新增，不改变既有 Emby 格式）
| 方法 | 路径 | 权限 / 作用 | 成功 |
|---|---|---|---|
| GET | /api/family/members | 拥有者，成员列表（不含密码/Token） | 200 MemberList |
| POST | /api/family/members | 拥有者，建账号与家庭关系，保持站主会话 | 201 Member |
| PATCH | /api/family/members/{memberId} | 拥有者，启停成员 `{isDisabled}` | 200 Member |
| GET | /api/family/grants | 拥有者的授权列表 | 200 GrantList |
| POST | /api/family/grants | 拥有者，首次授权/重新授权 | 200 MutationResult |
| GET | /api/family/grants/{grantId} | 原成员或对应拥有者，当前状态 | 200 Grant |
| POST | /api/family/grants/{grantId}/revoke | 对应拥有者，撤销 | 200 MutationResult |
| GET | /api/family/overview | 本人共享概览 | 200 Overview |
| GET | /api/family/grants/{grantId}/media | 原成员/拥有者，有效共享媒体页 | 200 MediaPage |
| GET | /api/family/operations/by-key | 原操作者；头 Idempotency-Key + query operationType=share_grant/share_revoke | 200 OperationResult |
| GET | /api/family/operations/{operationId} | 原操作者，历史操作 | 200 OperationResult |
成员重置密码沿用现有站主管理路径，本人密码与个人 Emby 连接信息沿用已有路径，不额外冻结重复接口。成员管理 POST/PATCH 的幂等命名空间为 member_create/member_status；共享写入为 share_grant/share_revoke。所有新增写路由必须带 Idempotency-Key。

## 5. 请求 / 返回
- POST members：`{username, password}`；沿用现有用户名/密码校验：详见 OpenAPI，密码仅创建时传入，禁止日志记录。返回 `{memberId, username, isDisabled, createdAt}`，不设置新成员会话 Cookie。
- PATCH member：`{isDisabled: boolean}`。禁用同事务使账号不可认证、删除网页会话、轮换该成员主 Token；短期 Token 每次重查启用状态；提交后取消本人共享代理流。恢复不恢复旧令牌，grant 行保持原版本与状态；账号门禁独立于 grantVersion。
- POST grants：`{storageId, memberId, expectedGrantVersion}`，首次 expected=null，存在关系（包含撤销态）必须带当前字符串版本；服务端从身份解析 ownerId，客户端不能指定。首次 active v1；已 active 同版本无变化；revoked→active 版本+1。
- POST revoke：`{expectedGrantVersion}` 必填；active→revoked 版本+1；已 revoked 且版本匹配无变化。新 key 陈旧版本 409；旧 key 先识别历史重放不再执行。
- Grant：`{grantId, ownerId, storageId, memberId, grantState, grantVersion, createdAt, updatedAt}`，不返回网盘 payload、providerUid、目录凭据或令牌。
- MutationResult：`{requestId, operationId, operationType, grantId, targetGrantVersion, committedGrantVersion, grantVersion, outcome, changed, errorCode, completedAt}`。成功 outcome=committed；grantVersion 是该次操作记录的快照（等于 committedGrantVersion），**不是当前状态**。changed=false 也可 committed；重放返回同一操作结果，requestId 仅关联本次 HTTP。
- 页码 page 默认1、pageSize 默认20/最大100；严格整数、不支持客户端 ownerId/memberId 过滤来换身份；稳定排序 grantId/media itemId。MediaPage 返回完整授权快照 grantId/grantVersion，以及 items、total、page/pageSize；items 是 `{itemId,name,mediaType}`（movie/tv/variety/anime，沿用真实 Emby ID），无凭据与直链。授权有效媒体详情仍经已有播放协议鉴权。

## 6. 幂等与事务
Idempotency-Key 长度 16–128，ASCII `[A-Za-z0-9_-]`，精确区分大小写，建议 UUID；请求 body 不重复放 key。保证至少 30 天可查询/重放；首版不运行自动清理，禁止把已保留 key 重执行。客户端一次用户意图用一个 key；结果不明只能复用原 key 或查询。
摘要使用操作类型、规范化路径和严格 Schema 后的稳定 JSON（共享无密码），不纳入故障注入头。相同作用域同 key 不同摘要 409 IDEMPOTENCY_CONFLICT。同 key 同摘要的已完成记录先返回历史结果；鉴权仍检查操作者有资格查看本次操作。并发 key 由数据库唯一约束串行收敛，不能依赖内存 Map。
统一锁顺序：幂等作用域→按 ID 排序账号行→网盘行→membership→grant→progress。PostgreSQL 可使用事务级 advisory lock（哈希碰撞只额外串行不降低正确性）+唯一约束；授权行 SELECT FOR UPDATE；SQLite BEGIN IMMEDIATE 串行写入。创建 grants 使用 ON CONFLICT 不抹去旧 grantId，再锁行核对 expected。所有授权/重新授权/撤销入口与进度写入遵守相同顺序。
进度鉴权与写入同事务，锁账号/grant 后重新核对媒体实际 owner/storage；资源行读取来自拥有者，progress.account_id 永远是认证观看者。事务提交或回滚边界显式，不先在事务外鉴权再盲写。授权与幂等记录同事务提交；通知失败不将 committed 改成 not_committed。

## 7. 标准错误与撤销结果
统一错误 `{error:{code,category,message,requestId,operation}}`，operation 可为 null；有操作结果时使用 OperationResult。message 固定脱敏文本，不回传数据库异常、Cookie、签名 URL。
| HTTP | code | category / outcome |
|---|---|---|
| 400 | VALIDATION_FAILED / IDEMPOTENCY_KEY_REQUIRED | validation / not_committed（仅本请求，未宣称当前状态） |
| 401 | UNAUTHENTICATED / ACCOUNT_DISABLED | authentication / null |
| 403 | OWNER_REQUIRED / CSRF_REJECTED | authorization / null |
| 404 | RESOURCE_NOT_FOUND | authorization / null；未知 operationId 不可枚举 |
| 409 | IDEMPOTENCY_CONFLICT / GRANT_VERSION_CONFLICT / USERNAME_CONFLICT / FAMILY_RELATION_CONFLICT / GRANT_VERSION_EXHAUSTED | conflict / not_committed |
| 403 | SHARE_REVOKED | authorization，已知原成员请求自己撤销的 grant media |
| 503 | AUTHORIZATION_UNAVAILABLE / MEDIA_LOAD_FAILED | unavailable / null，不能伪装空列表 |
| 503 | OPERATION_NOT_COMMITTED | unavailable / not_committed（仅驱动确认未提交/已回滚时） |
| 503 | OPERATION_OUTCOME_UNKNOWN | unavailable / unknown（提交确认丢失，绝不伪称回滚） |
成功撤销仅在 COMMIT 已确认后返回200 committed。驱动连接断开、超时或响应丢失不假设回滚；客户端保留 unknown。已知未提交的普通失败没有持久幂等终态时，恢复后用原 key 可重试；已有持久 not_committed 终态则原 key 返回同次失败，刷新当前状态后用户新意图才用新 key。

## 8. 授权入口与输出闸门
Emby 别名分流必须保持在网页登录门禁前；路由处理器自身校验主 Token/短期 Token、账号、当前 grant，而不是依赖 Cookie。短期 Token 绑定观看者+具体 item/source/storage+grantId/版本，只允许对应取流、下载、字幕，不许整库/成员管理。UserId 不等于认证观看者即拒绝；MediaSourceId/字幕 ID 必须属于该 item 与真实网盘，不接受 ownerId 冒充。
必须覆盖 Views/MediaFolders/Latest/Resume/NextUp/Search/电影剧季集详情/PlaybackInfo/视频 GET与HEAD与Range/Items Download/字幕/进度及已看写入；网页只读资源与管理写动作不可将成员全局换成站主。
缓存分共享资源与个人视图：前者 owner/storage/环境/资源版本，后者 viewer/grantId/grantVersion/环境/个人进度版本；Token 不进共享缓存。每个查询返回前再次确认权限，取链与注册流后、最终响应前二次检查；每次异步 read 之后、enqueue 之前检查闸门与取消。撤销先关闸门并终止下游，再传播上游/分片/刷新取消，异步清理不得阻塞关闭。旧流绑定版本变化即永久关闭，重新授权不能复活。
各 Node 执行上下文持有自己的注册表、1秒批量复核当前活动 grant；单轮含连接池排队的端到端截止1秒，短 READ COMMITTED 读取，超时/未知授权共享流失败关闭，不关拥有者独立流。限制查询批大小不限制合法播放人数。

## 9. 家庭媒体状态（冻结）
Overview=`{sharingState, grants}`，grants 是 GrantStateView 列表，每项在 Grant 上增加 mediaState/totalMedia。
sharingState=none（从未共享）/active（至少一条有效共享）/revoked（有历史但无有效共享）；不以 items.length 判断。active 条目仅在授权与全范围媒体查询均成功后返回 mediaState=ready/empty、totalMedia>=0；empty 仅可播放总量0，页为空不代表空库。revoked 条目 mediaState=null、totalMedia=null、不返回媒体，仅原成员/拥有者可查。列表失败返回非2xx；混合有效与撤销只清对应 grant，查询失败不推断撤销。

## 10. 历史结果与核实（冻结）
by-key 在请求发出但未拿到 operationId 时使用。只能原操作者查询指定 operationType+头 key，不返回别人的记录。找到已确认终态返回200；无记录或正在等待未提交事务返回200 `outcome=unknown`，operationId/grantId/版本/changed/completedAt/errorCode 均可 null（不得推断 not_committed）；数据库无法查返回503。by-id 仅已知 operationId，查无记录统一404。没有成功响应的故障不套5秒成功计时起点。
历史 committed/not_committed 不反推当前授权；前端用每个 grantId 的最高 BigInt 版本收敛当前状态，低版本不能覆盖高版本。例 v2撤销，v3重新授权：v2操作迟到只更新那次提示，原key重放不再撤销v3；新key expected=2返回409。

## 11. grantId 与版本（冻结）
同 owner/storage/member 首次一条 grantId，撤销保留，重新授权复用；不可变关系字段不能 PATCH，目标改变新关系新 ID。初始1，真实状态变化事务内原子+1；同key重放、已达目标且同版本无变化不递增。数据库重启不归零，版本不取时间戳。通知、Token、活动流复核及 API 字符串使用同一语义。

## 12. 构建、验收与交付门（冻结）
Dockerfile ARG CANDIDATE_FAULT_INJECTION 缺省/0发布、1候选、其他（包含空字符串）失败，不 ENV 导出。预编译源码准备器仅在1复制候选通知适配器到相同内部入口；发布 Next/workflow 编译输入不含候选源，最终 runner 不含候选开关/头/日志路径。候选变量 MEDIA_TRACK_CANDIDATE_SKIP_SHARE_REVOKE_NOTIFY 缺省/0正常，1允许逐请求 X-Scout-Candidate-Fault: skip-share-revoke-notify；非法启动失败。只跳过已提交、非重放撤销的本次通知，不跳鉴权、数据库变更、审计、复核。
5秒是**设计预算，非实测值**：撤销成功响应→输出闸门关闭，1秒复核等待+1秒查询+1秒处理+2秒余量。通知遗漏/正文停滞/背压/正常场景20次循环各记最差/P95，任一次超5秒不通过；另留FIN/RST等下游物证。进程冻结另列可用性，不冒充通知遗漏；直链只观察残留，撤销后重新签发必须失败。
静态审查通过、用户确认候选参数及测试授权之后才构建/演练。先 Dockerfile 提交后冻结完整业务 SHA；同 SHA 候选1与发布缺省分别记录 BUILD_COMMIT、镜像配置 Id、可用时 RepoDigest，Id同判候选作废，Id不同不证明生效。三串字面量候选必须出现、发布必须不出现，env与行为记录均齐。最终结论挂发布镜像Id，独立scoutfam-cand-smoke先新共享再取流/撤销；保留候选库到smoke通过，拆前pg_dump归档，down不带-v。现网容器、生产库、反代和卷全程不操作。
