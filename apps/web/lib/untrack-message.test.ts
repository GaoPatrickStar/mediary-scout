import { describe, expect, it } from "vitest";
import { formatUntrackCloudDeleteMessage } from "./untrack-message";
import type { UntrackCloudDeleteSummary } from "./workflow-runtime";

function drive(over: Partial<UntrackCloudDeleteSummary>): UntrackCloudDeleteSummary {
  return { storageId: "cs_quark", provider: "quark", label: "夸克网盘", outcome: "deleted", ...over };
}

describe("formatUntrackCloudDeleteMessage", () => {
  it("全部删除成功：说明已移入回收站并提示清空回收站", () => {
    const msg = formatUntrackCloudDeleteMessage([drive({}), drive({ storageId: "cs_123", provider: "pan123", label: "123网盘" })]);
    expect(msg).toContain("已取消追踪，网盘目录已移入回收站");
    expect(msg).toContain("夸克网盘、123网盘");
  });

  it("云端已不存在：按幂等成功提示", () => {
    const msg = formatUntrackCloudDeleteMessage([drive({ outcome: "already_absent" })]);
    expect(msg).toContain("未找到对应目录");
  });

  it("部分失败/跳过：列出每个盘的原因并提示手动清理", () => {
    const msg = formatUntrackCloudDeleteMessage([
      drive({}),
      drive({ storageId: "cs_123", provider: "pan123", label: "123网盘", outcome: "skipped_frozen" }),
      drive({ storageId: "cs_ty", provider: "tianyi", label: "天翼云盘", outcome: "failed", error: "超时", authError: true }),
      drive({ storageId: "cs_gy", provider: "guangya", label: "光鸭云盘", outcome: "skipped_unverified_legacy" }),
    ]);
    expect(msg).toContain("巡检不会再抓回");
    expect(msg).toContain("已删除：夸克网盘");
    expect(msg).toContain("123网盘 跳过（网盘已冻结/离线）");
    expect(msg).toContain("天翼云盘 删除失败（凭证失效，请重新连接网盘）");
    expect(msg).toContain("光鸭云盘 跳过（目录缺少 {tmdb-id} 标记且无法验证，未自动删除）");
    expect(msg).toContain("请手动检查/清理");
  });
});
