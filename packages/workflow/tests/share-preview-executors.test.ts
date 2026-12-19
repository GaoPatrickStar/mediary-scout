import { describe, expect, it } from "vitest";
import { Pan123StorageExecutor } from "../src/pan123-storage-executor.js";
import { QuarkStorageExecutor } from "../src/quark-storage-executor.js";
import { Pan123AuthError, type Pan123Client } from "../src/pan123-client.js";
import { QuarkAuthError } from "../src/quark-cookie-client.js";

/** CN-01: read-only share preview on the two brands that can list a share. */

describe("Pan123StorageExecutor.previewShare", () => {
  function executor(listShareDir: (input: { parentFileId?: string }) => Promise<unknown>) {
    return new Pan123StorageExecutor({
      client: { listShareDir } as unknown as Pan123Client,
      writeScopeDirectoryIds: ["ROOT"],
      sleep: async () => {},
    });
  }

  it("lists a share's files (folders expanded one level) with sizes and request count", async () => {
    const calls: Array<string | undefined> = [];
    const exec = executor(async ({ parentFileId }) => {
      calls.push(parentFileId);
      if (parentFileId === undefined) {
        return [
          { id: "d1", name: "Season 1", size: 0, etag: "e", isFolder: true },
          { id: "f0", name: "Show.S01E01.1080p.mkv", size: 2_000, etag: "e", isFolder: false },
        ];
      }
      return [{ id: "f1", name: "Show.S01E02.1080p.mkv", size: 2_500, etag: "e", isFolder: false }];
    });
    const listing = await exec.previewShare({ url: "https://www.123pan.com/s/abc-def" });
    expect(listing.status).toBe("complete");
    expect(listing.requests).toBe(2);
    expect(calls).toEqual([undefined, "d1"]);
    expect(listing.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "Season 1", isFolder: true }),
        expect.objectContaining({ path: "Show.S01E01.1080p.mkv", sizeBytes: 2_000 }),
        expect.objectContaining({ path: "Season 1/Show.S01E02.1080p.mkv", sizeBytes: 2_500 }),
      ]),
    );
  });

  it("marks the listing partial when the request bound stops folder expansion", async () => {
    const exec = executor(async ({ parentFileId }) =>
      parentFileId === undefined
        ? [
            { id: "d1", name: "Season 1", size: 0, etag: "e", isFolder: true },
            { id: "d2", name: "Season 2", size: 0, etag: "e", isFolder: true },
          ]
        : [],
    );
    const listing = await exec.previewShare({ url: "https://www.123pan.com/s/abc-def", maxRequests: 2 });
    expect(listing.status).toBe("partial");
    expect(listing.requests).toBe(2);
  });

  it("dead / unparseable share → unavailable (never throws); auth errors still surface", async () => {
    const dead = executor(async () => {
      throw new Error("分享已失效");
    });
    const listing = await dead.previewShare({ url: "https://www.123pan.com/s/abc-def" });
    expect(listing).toMatchObject({ status: "unavailable", files: [], reason: "share_listing_failed" });

    const unparseable = await dead.previewShare({ url: "not a share" });
    expect(unparseable.status).toBe("unavailable");

    const auth = executor(async () => {
      throw new Pan123AuthError("登录已过期");
    });
    await expect(auth.previewShare({ url: "https://www.123pan.com/s/abc-def" })).rejects.toThrow(
      Pan123AuthError,
    );
  });
});

describe("QuarkStorageExecutor.previewShare", () => {
  function executor(overrides: {
    getShareToken?: () => Promise<string>;
    listShareDetail?: (input: { pdirFid?: string }) => Promise<unknown>;
  }) {
    return new QuarkStorageExecutor({
      client: {
        getShareToken: overrides.getShareToken ?? (async () => "stoken"),
        listShareDetail: overrides.listShareDetail ?? (async () => []),
      } as never,
      writeScopeDirectoryIds: ["ROOT"],
      minVideoSizeBytes: 1,
    });
  }

  it("lists a share's files with sizes (folders expanded one level)", async () => {
    const exec = executor({
      listShareDetail: async ({ pdirFid }) =>
        pdirFid === "0"
          ? [
              { fid: "d1", file_name: "Season 1", dir: true, size: 0 },
              { fid: "f0", file_name: "Show.S01E01.1080p.mkv", dir: false, size: "2000" },
            ]
          : [{ fid: "f1", file_name: "Show.S01E02.1080p.mkv", dir: false, size: 2500 }],
    });
    const listing = await exec.previewShare({ url: "https://pan.quark.cn/s/abc123" });
    expect(listing.status).toBe("complete");
    expect(listing.requests).toBe(3); // token + root + one folder
    expect(listing.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "Season 1", isFolder: true }),
        expect.objectContaining({ path: "Show.S01E01.1080p.mkv", sizeBytes: 2_000 }),
        expect.objectContaining({ path: "Season 1/Show.S01E02.1080p.mkv", sizeBytes: 2_500 }),
      ]),
    );
  });

  it("denied / dead share → unavailable; auth errors still surface", async () => {
    const denied = executor({
      listShareDetail: async () => {
        throw new Error("分享已取消");
      },
    });
    const listing = await denied.previewShare({ url: "https://pan.quark.cn/s/abc123" });
    expect(listing).toMatchObject({ status: "unavailable", files: [], reason: "share_listing_failed" });

    const auth = executor({
      getShareToken: async () => {
        throw new QuarkAuthError("require login", 31001);
      },
    });
    await expect(auth.previewShare({ url: "https://pan.quark.cn/s/abc123" })).rejects.toThrow(
      QuarkAuthError,
    );
  });
});
