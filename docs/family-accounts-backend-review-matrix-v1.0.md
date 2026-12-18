# 家庭账号后端静态审查映射 v1.0

范围：独立研发树中的后端路由、Emby、撤销流闸门和迁移。本文为契约/实现映射，不是测试用例脚本，不包含已执行的功能结果。正式验收行级模板由小心超人维护，候选确认与测试授权前禁止运行。

## 静态审查定位

| 审查面 | 实现定位 | 静态约束 / 后续应留物证 |
|---|---|---|
| 认证与IDOR | family-share-http.ts、service.ts；proxy.ts family handler guarded | 签名会话与启用账号；未认证401而非307；非站主管理403，跨租户目标404；Emby别名仍在网页登录门禁前 |
| Schema | family-share-schemas.ts、http.ts | strict JSON、16KiB、Idempotency-Key、BIGINT十进制字符串、合法分页、same-origin；不修复来源标识 |
| 幂等与并发 | service.findReplay/mutationTransaction/changeGrant；store.transaction | 数据库key唯一＋摘要绑定，原key历史重放先于当前版本比较；稳定grantId、状态变化才+1；账号→网盘→membership→grant统一锁顺序 |
| 提交与回滚 | store.TransactionFailure；apply.FamilyMigrationError | commit已确认才成功；提交确认丢失unknown；确认rollback才not_committed；迁移SQL不再自行BEGIN/COMMIT |
| 索引与批量 | migrations/family-v1；streams.poll | 关系/幂等唯一键，member/state索引；活动授权批量复核，复核deadline含排队；不把查询批量限额当播放路数限额 |
| 凭据与错误 | http.runFamilyRoute、service；gate/notify结构化日志 | 不返回密码、Token、网盘payload/签名URL；日志仅请求/操作/stream/grant标识、版本、状态码；HMAC使用已有稳定身份秘密 |

## A / B / C 证据映射（均未执行）

| 组 | 契约动作 / 场景 | 预期语义 | 实现与物证字段 |
|---|---|---|---|
| A | 未登录、非拥有者、跨成员查询/变更 | 家庭API401/403/404；不能因Cookie存在跳过数据库权限 | HTTP状态、error.code、requestId；family route→http→service |
| A | 同key同请求 / 同key参数改变 / 旧key重放 | 同次历史结果；参数冲突409；不会再次撤销新版本 | operationId、grantId、targetGrantVersion、committedGrantVersion、grantVersion；operations/by-key与by-id独立于当前grant |
| A | 撤销v2后恢复v3，旧响应迟到 | 历史结果不覆盖当前v3；新key携带旧expected返回409 | 当前grant响应与操作历史分开；前端最高BigInt版本规则由甜心超人提供 |
| A | 查询有效共享空库 / 已撤销 / 加载故障 | ready/empty仅在真实查询成功后；revoked无媒体；失败非2xx不假空 | sharingState、grantState、mediaState、totalMedia；media.ts→loadFamilyMedia真实catalog |
| A | 同片成员进度与站主进度 | progress.account_id为认证viewer，撤销不删历史 | familyEmby.withPlaybackProgress→withFamilyProgressTransaction→assertFamilyCopyInTransaction→tx进度SQL |
| B | 正常撤销 | committed响应后新查询/取流/进度拒绝，可控流关闭；非重放才正常通知 | 请求响应关联、share_revoke_notify_sent、family_stream_registered/gate_closed、streamId/grantId/版本/UTC毫秒、下游FIN/RST |
| B | 候选只跳过本次通知 | 已提交授权仍持久化；周期复核必须关闭对应grant流 | candidate_share_revoke_notify_skipped；DB版本/状态、闸门日志、socket物证；不得暂停整个进程冒充 |
| B | 上游正文停滞 / 客户端背压 | 闸门不依赖read完成或客户端继续pull，恢复不得补数据 | gate_closed；上游cancel、下游FIN/RST或连接终止；read之后/每enqueue之前检查 |
| B | 授权DB失联或复核超时 | 未能证实的共享流fail-closed；不宣称数据库撤销成功 | 复核截止→gate_closed→socket终止独立时间轴；无committed响应不套正常起点 |
| B | 另一有效grant与拥有者独立流 | 不因一条grant撤销而全局取消；旧流不被重新授权复活 | 每条流绑定viewer＋单一grant；本地通知和批量复核逐grant处理 |
| B | 跨上下文禁用→恢复 / 旧member_status重放 | 旧认证代际永久失效；重放不重复断流，不取消恢复后的新代际 | Access/Gate绑定已验证Token代际，poll同轮查当前代际；非重放提交只取消禁用前代际，原始Token和指纹均不进日志 |
| C | 已交付网盘直链撤销后残留 | 只观察，不承诺即时失效；实际失效时间由网盘决定 | 签发/撤销/最后可访问时刻、盘型、是否重签；不记录带签名的完整URL |
| C | 撤销后经巡影重新取链 | 必须拒绝，不能以旧Token仍能认证代替资源授权 | 新请求状态、当前grant版本与真实media/storage归属；与旧直链观察分列 |

B组正常/通知遗漏/正文停滞/背压的正式记录按既定每场景20次，保留最差与P95；5秒仍为设计预算、非实测值。闸门时间戳仅说明应用输出闸门状态，不单独证明socket最后一字节或FIN/RST。

## 构建与迁移门

- PRD提交6438576已merge进同一研发树；最终业务SHA由宅博士在前后端合入后锁定。
- Docker ARG缺省/0发布、1候选、其他失败；准备器隔离候选源；最终runner静态扫描三串字面量。FAMILY_BUILD_MODE是有意保留的镜像内标识，不是ENV或运行时注入开关。
- 候选/发布镜像Id相同即作废；不同也不证明生效。最终结论挂发布镜像Id，不能用候选结论代替。
- 一次性迁移runner归粗心超人，固定驱动和命令，不进业务镜像；连接失败/COMMIT确认丢失必须报unknown并回读版本。
- 本轮仅源码静态检查，不构建、测试、迁移、不触碰生产；小心超人正式签字与用户候选确认前不启动候选。

认证故障的静态边界：request scope获取与身份验证分开，仅明确无请求context允许worker默认身份；请求内授权数据库故障不能提升为站主。同源默认取严格实际Host，代理origin走显式白名单，不用未经认证转发头。
