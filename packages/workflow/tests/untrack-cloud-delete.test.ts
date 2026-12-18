import { describe, expect, it } from "vitest";
import { deleteUntrackedCloudFiles } from "../src/index.js";
import type { StorageExecutor, UntrackCloudDeleteTarget, UntrackDeletionSnapshot } from "../src/index.js";

interface FakeDir {
  id: string;
  name: string;
  children?: FakeDir[];
  files?: Array<{ path: string }>;
}

/** Minimal tree-backed executor: listChildDirectories / listTree / removeDirectory. */
class TreeExecutor {
  removed: string[] = [];
  failOn?: string;
  readonly dirs = new Map<string, FakeDir>();

  constructor(roots: FakeDir[]) {
    for (const root of roots) this.index(root);
  }

  private index(dir: FakeDir): void {
    this.dirs.set(dir.id, dir);
    for (const child of dir.children ?? []) this.index(child);
  }

  async listChildDirectories(id: string): Promise<Array<{ id: string; name: string }>> {
    if (this.failOn === id) throw new Error("boom");
    const dir = this.dirs.get(id);
    return (dir?.children ?? []).map((c) => ({ id: c.id, name: c.name }));
  }

  async listTree(input: { directoryId: string; maxDepth?: number }): Promise<Array<{ path: string }>> {
    const dir = this.dirs.get(input.directoryId);
    return (dir?.files ?? []).map((f) => ({ path: f.path }));
  }

  async removeDirectory(id: string): Promise<{ removed: boolean }> {
    if (this.failOn === id) throw new Error("boom");
    this.removed.push(id);
    for (const dir of this.dirs.values()) {
      if (dir.children) dir.children = dir.children.filter((c) => c.id !== id);
    }
    return { removed: true };
  }
}

function snapshot(over: Partial<UntrackDeletionSnapshot> = {}): UntrackDeletionSnapshot {
  return {
    title: { id: "tmdb_tv_231620", title: "现在就出发", year: 2023, tmdbId: 231620, type: "tv" },
    wholeTitle: false,
    seasons: [{ seasonNumber: 4, storageDirectoryId: "dir_s4", fileIds: ["f1", "f2"] }],
    ...over,
  };
}

function target(executor: TreeExecutor, over: Partial<UntrackCloudDeleteTarget> = {}): UntrackCloudDeleteTarget {
  return {
    storageId: "cs_quark",
    provider: "quark",
    label: "夸克网盘",
    status: "active",
    snapshot: snapshot(),
    categoryCids: ["tv_root"],
    remainingTrackedSeasonsOnDrive: 1,
    executor: executor as unknown as StorageExecutor,
    ...over,
  };
}

function standardTree(): TreeExecutor {
  return new TreeExecutor([
    {
      id: "tv_root",
      name: "电视剧",
      children: [
        {
          id: "show_231620",
          name: "现在就出发 (2023) {tmdb-231620}",
          children: [
            { id: "dir_s1", name: "Season 01" },
            { id: "dir_s4", name: "Season 04" },
          ],
        },
      ],
    },
  ]);
}

describe("deleteUntrackedCloudFiles", () => {
  it("整部剧集：删除作品目录", async () => {
    const ex = standardTree();
    const res = await deleteUntrackedCloudFiles({
      targets: [target(ex, { snapshot: snapshot({ wholeTitle: true }) })],
    });
    expect(res.perDrive[0]).toMatchObject({ outcome: "deleted", targetPath: "现在就出发 (2023) {tmdb-231620}" });
    expect(ex.removed).toEqual(["show_231620"]);
  });

  it("单季：只删 Season 04，其他季与作品目录保留", async () => {
    const ex = standardTree();
    const res = await deleteUntrackedCloudFiles({ targets: [target(ex)] });
    expect(res.perDrive[0]).toMatchObject({ outcome: "deleted" });
    expect(res.perDrive[0]!.targetPath).toContain("Season 04");
    expect(ex.removed).toEqual(["dir_s4"]);
  });

  it("单季且该盘已无其他季追踪、目录已空 → 空壳作品目录一并清理", async () => {
    const ex = new TreeExecutor([
      {
        id: "tv_root",
        name: "电视剧",
        children: [
          { id: "show_231620", name: "现在就出发 (2023) {tmdb-231620}", children: [{ id: "dir_s4", name: "Season 04" }] },
        ],
      },
    ]);
    const res = await deleteUntrackedCloudFiles({
      targets: [target(ex, { remainingTrackedSeasonsOnDrive: 0 })],
    });
    expect(res.perDrive[0]!.outcome).toBe("deleted");
    expect(ex.removed).toEqual(["dir_s4", "show_231620"]);
  });

  it("单季但同盘还有别的季在追踪 → 作品目录必须保留", async () => {
    const ex = standardTree();
    await deleteUntrackedCloudFiles({ targets: [target(ex, { remainingTrackedSeasonsOnDrive: 1 })] });
    expect(ex.removed).toEqual(["dir_s4"]);
  });

  it("单季且目录里还有别的东西（手工文件）→ 不删作品目录", async () => {
    const ex = standardTree();
    ex.dirs.get("show_231620")!.files = [{ path: "我自己的文件.mp4" }];
    await deleteUntrackedCloudFiles({ targets: [target(ex, { remainingTrackedSeasonsOnDrive: 0 })] });
    expect(ex.removed).toEqual(["dir_s4"]);
  });

  it("冻结/离线网盘：跳过且不调用任何删除", async () => {
    const ex = standardTree();
    const res = await deleteUntrackedCloudFiles({ targets: [target(ex, { status: "frozen" })] });
    expect(res.perDrive[0]!.outcome).toBe("skipped_frozen");
    expect(ex.removed).toEqual([]);
  });

  it("目录已不存在：already_absent", async () => {
    const ex = new TreeExecutor([{ id: "tv_root", name: "电视剧", children: [] }]);
    const res = await deleteUntrackedCloudFiles({ targets: [target(ex)] });
    expect(res.perDrive[0]!.outcome).toBe("already_absent");
  });

  it("无 {tmdb-id} 的旧目录且无法验证：skipped_unverified_legacy 不盲删", async () => {
    const ex = new TreeExecutor([
      {
        id: "tv_root",
        name: "电视剧",
        children: [{ id: "old_show", name: "现在就出发 (2023)", children: [{ id: "old_s4", name: "Season 04" }] }],
      },
    ]);
    const res = await deleteUntrackedCloudFiles({ targets: [target(ex)] });
    expect(res.perDrive[0]!.outcome).toBe("skipped_unverified_legacy");
    expect(ex.removed).toEqual([]);
  });

  it("无 {tmdb-id} 的旧目录但快照目录 id 对得上：允许删除", async () => {
    const ex = new TreeExecutor([
      {
        id: "tv_root",
        name: "电视剧",
        children: [{ id: "old_show", name: "现在就出发 (2023)", children: [{ id: "old_s4", name: "Season 04" }] }],
      },
    ]);
    const res = await deleteUntrackedCloudFiles({
      targets: [target(ex, { snapshot: snapshot({ seasons: [{ seasonNumber: 4, storageDirectoryId: "old_s4", fileIds: [] }] }) })],
    });
    expect(res.perDrive[0]!.outcome).toBe("deleted");
    expect(ex.removed).toEqual(["old_s4"]);
  });

  it("单盘失败不影响其它盘：逐盘结果各自独立", async () => {
    const good = standardTree();
    const bad = standardTree();
    bad.failOn = "tv_root";
    const res = await deleteUntrackedCloudFiles({
      targets: [
        target(bad, { storageId: "cs_bad", label: "123网盘" }),
        target(good, { storageId: "cs_good", label: "夸克网盘" }),
      ],
    });
    expect(res.perDrive[0]).toMatchObject({ storageId: "cs_bad", outcome: "failed" });
    expect(res.perDrive[1]).toMatchObject({ storageId: "cs_good", outcome: "deleted" });
    expect(good.removed).toEqual(["dir_s4"]);
  });
});
