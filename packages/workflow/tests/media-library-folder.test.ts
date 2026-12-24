import { describe, expect, it } from "vitest";
import {
  ensureMediaLibraryDirectory,
  findExistingMediaLibraryDirectory,
  legacyMediaLibraryFolderName,
  mediaLibraryFolderName,
  tmdbIdFromMediaLibraryFolderName,
} from "../src/media-library-folder.js";
import { FakeStorageExecutor } from "../src/fakes.js";

describe("mediaLibraryFolderName", () => {
  it("formats Title (Year) {tmdb-id}", () => {
    expect(mediaLibraryFolderName({ title: "2001太空漫游", year: 1968, tmdbId: 62 })).toBe(
      "2001太空漫游 (1968) {tmdb-62}",
    );
  });

  it("falls back year to em-dash when missing or zero", () => {
    expect(mediaLibraryFolderName({ title: "X", year: null, tmdbId: 1 })).toBe("X (—) {tmdb-1}");
    expect(mediaLibraryFolderName({ title: "X", year: 0, tmdbId: 1 })).toBe("X (—) {tmdb-1}");
    expect(legacyMediaLibraryFolderName({ title: "X", year: undefined })).toBe("X (—)");
  });
});

describe("ensureMediaLibraryDirectory", () => {
  it("creates the new-format name when parent is empty", async () => {
    const executor = new FakeStorageExecutor();
    const id = await ensureMediaLibraryDirectory({
      executor,
      parentId: "movies_root",
      title: "盗梦空间",
      year: 2010,
      tmdbId: 27205,
    });
    const kids = await executor.listChildDirectories("movies_root");
    expect(kids).toEqual([{ id, name: "盗梦空间 (2010) {tmdb-27205}" }]);
  });

  it("reuses legacy Title (Year) without creating a duplicate", async () => {
    const executor = new FakeStorageExecutor();
    const legacyId = await executor.createDirectory({
      name: "盗梦空间 (2010)",
      parentId: "movies_root",
    });
    const id = await ensureMediaLibraryDirectory({
      executor,
      parentId: "movies_root",
      title: "盗梦空间",
      year: 2010,
      tmdbId: 27205,
    });
    expect(id).toBe(legacyId);
    const kids = await executor.listChildDirectories("movies_root");
    expect(kids).toHaveLength(1);
    expect(kids[0]!.name).toBe("盗梦空间 (2010)");
  });

  it("prefers the new-format name when both could exist", async () => {
    const executor = new FakeStorageExecutor();
    await executor.createDirectory({ name: "Show (2024)", parentId: "tv_root" });
    const preferredId = await executor.createDirectory({
      name: "Show (2024) {tmdb-99}",
      parentId: "tv_root",
    });
    const id = await ensureMediaLibraryDirectory({
      executor,
      parentId: "tv_root",
      title: "Show",
      year: 2024,
      tmdbId: 99,
    });
    expect(id).toBe(preferredId);
  });

  it("extracts TMDB IDs across canonical and Emby/MoviePilot bracket formats", () => {
    expect(tmdbIdFromMediaLibraryFolderName("熊家餐馆 (2022) {tmdb-136315}")).toBe(136315);
    expect(tmdbIdFromMediaLibraryFolderName("熊家餐馆 (2022) [tmdbid=136315]")).toBe(136315);
    expect(tmdbIdFromMediaLibraryFolderName("熊家餐馆 (2022) {tmdbid-136315}")).toBe(136315);
    expect(tmdbIdFromMediaLibraryFolderName("熊家餐馆 (2022) [tmdb-136315]")).toBe(136315);
    expect(tmdbIdFromMediaLibraryFolderName("熊家餐馆 (2022)")).toBeNull();
  });

  it("reuses existing folder anchored by TMDB ID when title localizes from English to Chinese", async () => {
    const executor = new FakeStorageExecutor();
    const existingId = await executor.createDirectory({
      name: "The Bear (2022) {tmdb-136315}",
      parentId: "tv_root",
    });
    const found = await findExistingMediaLibraryDirectory({
      executor,
      parentId: "tv_root",
      title: "熊家餐馆",
      year: 2022,
      tmdbId: 136315,
    });
    expect(found).toBe(existingId);

    const ensured = await ensureMediaLibraryDirectory({
      executor,
      parentId: "tv_root",
      title: "熊家餐馆",
      year: 2022,
      tmdbId: 136315,
    });
    expect(ensured).toBe(existingId);
    expect(await executor.listChildDirectories("tv_root")).toHaveLength(1);
  });

  it("reuses existing [tmdbid=N] folder without creating a duplicate", async () => {
    const executor = new FakeStorageExecutor();
    const existingId = await executor.createDirectory({
      name: "盗梦空间 (2010) [tmdbid=27205]",
      parentId: "movies_root",
    });
    const ensured = await ensureMediaLibraryDirectory({
      executor,
      parentId: "movies_root",
      title: "盗梦空间",
      year: 2010,
      tmdbId: 27205,
    });
    expect(ensured).toBe(existingId);
    expect(await executor.listChildDirectories("movies_root")).toHaveLength(1);
  });
});
