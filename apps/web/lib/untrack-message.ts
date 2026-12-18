import type { UntrackCloudDeleteSummary } from "./workflow-runtime";

/** Human summary of the per-drive cloud deletion outcomes. */
export function formatUntrackCloudDeleteMessage(perDrive: UntrackCloudDeleteSummary[]): string {
  const labelOf = (d: UntrackCloudDeleteSummary) => d.label || d.provider;
  const deleted = perDrive.filter((d) => d.outcome === "deleted");
  const absent = perDrive.filter((d) => d.outcome === "already_absent");
  const skipped = perDrive.filter((d) => d.outcome === "skipped_frozen" || d.outcome === "skipped_unverified_legacy");
  const failed = perDrive.filter((d) => d.outcome === "failed");
  if (failed.length === 0 && skipped.length === 0) {
    const names = [...deleted, ...absent].map(labelOf).join("、");
    if (deleted.length === 0) {
      return `已取消追踪；网盘上未找到对应目录（可能已手动删除）${names ? `：${names}` : ""}。`;
    }
    return `已取消追踪，网盘目录已移入回收站（${names}）。部分网盘需手动清空回收站后才释放容量。`;
  }
  const parts: string[] = ["已取消追踪（巡检不会再抓回）"];
  if (deleted.length > 0) parts.push(`已删除：${deleted.map(labelOf).join("、")}`);
  if (absent.length > 0) parts.push(`云端已不存在：${absent.map(labelOf).join("、")}`);
  for (const d of skipped) {
    const why =
      d.outcome === "skipped_frozen"
        ? "网盘已冻结/离线"
        : "目录缺少 {tmdb-id} 标记且无法验证，未自动删除";
    parts.push(`${labelOf(d)} 跳过（${why}）`);
  }
  for (const d of failed) {
    parts.push(`${labelOf(d)} 删除失败（${d.authError ? "凭证失效，请重新连接网盘" : d.error ?? "未知错误"}）`);
  }
  parts.push("以下网盘请手动检查/清理剩余目录");
  return `${parts.join("；")}。`;
}

