/**
 * Frozen copy constants & formatters for Family Sharing UI.
 * Strictly aligned with:
 * - PRD v1.0 (F2 / F3 / F4 / F5)
 * - Frontend Annex v1.0 冻结版 (SHA-256 c1727ef99201f7c0a965b64d7f3b087aec746fe4ff00537a24cf713175e48cec; §2 / §3 / §4 / §6)
 * - Frozen API Contract v1.0 (§7 / §9 / §10)
 */

import type { FamilyMediaType } from "./family-share-types";

export const REVOKE_CONFIRM_COPY = {
  title: (memberName: string, driveLabel: string) =>
    `撤销对「${memberName}」的「${driveLabel}」共享？`,
  paragraphs: [
    "撤销生效后，该成员通过巡影对此网盘发起的新媒体查询、播放取流和进度写入请求将被拒绝，服务端代理播放连接会主动断开。",
    "注意：已交付的网盘直链可能仍可访问，实际失效时间由网盘决定；客户端已缓冲或已下载内容无法收回，不保证所有设备画面立即停止。",
    "该成员的历史观看进度会保留，后续恢复共享可继续续播。",
  ] as const,
  confirmButton: "确认撤销",
  cancelButton: "取消",
} as const;

export const REVOKE_OUTCOME_COPY = {
  committed: {
    headline: (memberName: string, driveLabel: string) =>
      `本次撤销已提交：已撤销对「${memberName}」的「${driveLabel}」共享授权。`,
    detail:
      "已交付的网盘直链可能仍可访问，实际失效时间由网盘决定；客户端已缓冲或已下载内容无法收回，不代表所有设备已停止播放。",
    refreshFailedDetail:
      "该次撤销已提交，但刷新最新共享授权列表失败；请手动刷新共享状态确认当前权威权限。",
  },
  notCommitted: {
    headline: "本次撤销未完成，请刷新共享状态后重试。",
    detail: "即使播放连接因服务异常临时中断，也不代表共享已撤销。",
    versionConflictDetail:
      "检测到共享授权版本已发生变化，本次撤销未生效。请刷新共享状态核对当前权限后再决定是否重新发起。",
  },
  unknown: {
    verifyingHeadline: "撤销结果待确认，正在核实中…",
    verifyingDetail: (attempt: number, maxAttempts: number) =>
      `正在使用原请求核实提交结果（第 ${attempt} / ${maxAttempts} 次），请勿关闭页面或重复新建请求。`,
    unresolvedHeadline:
      "暂无法确认本次撤销是否已生效，请点击「再次核实」或使用原请求「重试撤销」。",
    unresolvedDetail:
      "结果明确前不会自动判定成功或失败；「重试撤销」将复用原幂等请求键，不会错误撤销后续重新授权。",
  },
  actions: {
    refreshState: "刷新共享状态",
    verifyAgain: "再次核实",
    retryWithOriginalKey: "重试撤销",
    dismissNotice: "收起提示",
  },
} as const;

export const FAMILY_MEDIA_STATE_COPY = {
  s1None: {
    title: "暂无家庭共享",
    description: "你尚未获得家庭网盘共享授权，请联系资源拥有者为你开启共享。",
    refreshLabel: "刷新状态",
  },
  s2Empty: {
    title: "共享网盘暂无可播放内容",
    memberDescription: (driveLabel: string) =>
      `「${driveLabel}」目前还没有已入库的可播放媒体，稍后再来刷新看看。`,
    ownerDescription: "该网盘暂无可播放内容，可前往资源管理或搜索页获取。",
    refreshLabel: "刷新",
    ownerManageLabel: "前往搜索获取",
  },
  s2PageEmpty: {
    title: "当前页暂无条目",
    description: "当前页码超出可播放列表范围，共享网盘并非空库。",
    backToFirstPage: "返回第 1 页",
  },
  s3Revoked: {
    title: (driveLabel: string) => `「${driveLabel}」共享权限已撤销`,
    allRevokedTitle: "家庭共享权限已撤销",
    description:
      "该共享网盘的可访问媒体列表已清除；你的历史观看进度仍会保留，恢复授权后可续播。",
    permissionChangedNotice:
      "共享权限已变更：该共享网盘访问已撤销，可访问媒体列表已清除，历史观看进度已保留。",
    dismissLabel: "知道了",
  },
  s4Error: {
    title: "加载失败，请重试",
    description: "暂时无法获取家庭共享或媒体列表，请检查网络或稍后重试。",
    reloadLabel: "重新加载",
    staleCacheWarning:
      "当前仅显示上次加载的缓存内容，非最新授权状态，播放与进度将由服务端实时校验",
  },
  unauthenticated: {
    title: "登录状态已失效",
    description: "当前会话未认证或账号已停用，请重新登录后查看家庭共享内容。",
    loginLabel: "前往登录",
  },
  notFound: {
    title: "目标不存在或无权访问",
    description: "未找到对应的共享授权记录，请刷新共享状态核对当前权限。",
    refreshLabel: "刷新状态",
  },
} as const;

export const FAMILY_PANEL_COPY = {
  sectionTitle: "家庭成员与网盘共享",
  sectionNote:
    "成员来自 HUB（启用状态以 HUB 为准）；按单条网盘绑定向成员授予只读观影与个人进度权限，成员无需绑定网盘，且无法查看你的网盘凭据。",
  emptyMembers: "尚未创建任何家庭成员账号。",
  emptyGrants: "尚未向任何家庭成员共享网盘",
  emptyOwnerDrives: "当前尚未连接可用网盘，请先在「网盘」分区完成连接后再发起共享。",
  hubMembersEmpty:
    "HUB 暂未返回可用成员；请确认 HUB 中已启用成员，然后点击「刷新共享状态」。",
  hubMemberNeverSignedIn: "未建立巡影映射（首次登录或授权时自动建立）",
  memberCreatedHint: (username: string) =>
    `已创建家庭成员「${username}」（当前站主会话保持不变）。请将登录地址、用户名与初始密码交给对方。`,
  grantCommittedHint: (memberName: string, driveLabel: string, version: string, changed: boolean) =>
    changed
      ? `已开启对「${memberName}」的「${driveLabel}」共享授权（版本 v${version}）。`
      : `「${memberName}」已持有「${driveLabel}」的有效共享授权（版本 v${version}）。`,
} as const;

export function formatMediaTypeLabel(mediaType: FamilyMediaType): string {
  switch (mediaType) {
    case "movie":
      return "电影";
    case "tv":
      return "剧集";
    case "variety":
      return "综艺";
    case "anime":
      return "动漫";
  }
}

export function formatErrorWithRequestId(baseMessage: string, requestId: string | null): string {
  return requestId ? `${baseMessage}（请求标识：${requestId}）` : baseMessage;
}
