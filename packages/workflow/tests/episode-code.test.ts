import { describe, expect, it } from "vitest";
import {
  episodeCodeFromFileName,
  inferSeasonFileEpisodeCode,
  seasonEpisodeCodeFromFileName,
} from "../src/index.js";

describe("episodeCodeFromFileName", () => {
  it("parses standard SxxExx names", () => {
    expect(episodeCodeFromFileName("Show.S02E12.2160p.mkv")).toBe("S02E12");
    expect(episodeCodeFromFileName("show s01e05.mkv")).toBe("S01E05");
  });

  it("parses 4-digit episode numbers for 1000+ episode anime (One Piece etc.)", () => {
    // \d{1,3} truncated "E1050" -> "E105"; long-running anime needs 4 digits.
    expect(episodeCodeFromFileName("One.Piece.S01E1050.mkv")).toBe("S01E1050");
    expect(episodeCodeFromFileName("海贼王 第1050集.mp4")).toBe("S01E1050");
  });

  it("normalizes filename padding to the same keys used by episode state and copies", () => {
    expect(episodeCodeFromFileName("凡人修仙传 S01E001.mp4")).toBe("S01E01");
    expect(episodeCodeFromFileName("Show.S02E009.mkv")).toBe("S02E09");
    expect(episodeCodeFromFileName("Show.S01E0100.mkv")).toBe("S01E100");
    expect(episodeCodeFromFileName("第0005集.mp4")).toBe("S01E05");
  });

  it("does not mistake a stray non-episode number for the episode", () => {
    // No [Ee] prefix before 2160 — quality, not an episode.
    expect(episodeCodeFromFileName("Show.S01E05.2160p.mkv")).toBe("S01E05");
    expect(episodeCodeFromFileName("Movie.2023.2160p.mkv")).toBeNull();
  });

  it("rejects non-episode extras (PV/SP/NCOP/NCED/Trailer/花絮/预告) and multi-episode combined files", () => {
    for (const extra of [
      "Show.PV01.1080p.mp4",
      "Show.SP01.1080p.mkv",
      "Show.NCOP1.1080p.mkv",
      "Show.NCED2.1080p.mkv",
      "Show.Trailer.2026.2160p.mkv",
      "仙逆 第01集花絮.mp4",
      "仙逆 02 预告.mp4",
    ]) {
      expect(episodeCodeFromFileName(extra), extra).toBeNull();
      expect(seasonEpisodeCodeFromFileName(extra, 1), extra).toBeNull();
    }

    for (const multi of [
      "Show.S01E01-E02.2160p.mkv",
      "Show.S01E01E02.1080p.mkv",
      "Show.E01-E02.mp4",
      "Show.EP03-EP04.mp4",
    ]) {
      expect(episodeCodeFromFileName(multi), multi).toBeNull();
      expect(seasonEpisodeCodeFromFileName(multi, 1), multi).toBeNull();
    }
  });

  it("protects ambiguous variety split parts while preserving official 先导 episodes and full 第N期/第N话/01v2", () => {
    // Ambiguous variety split parts must NOT be coerced into a single canonical episode code
    for (const split of [
      "哈哈哈哈哈 第05期上.mp4",
      "哈哈哈哈哈 第05期下.mp4",
      "哈哈哈哈哈 第03期 纯享版.mp4",
      "哈哈哈哈哈 第03期 加更版.mp4",
    ]) {
      expect(seasonEpisodeCodeFromFileName(split, 1), split).toBeNull();
    }

    // Official 先导片 numbered as S01E01 (like 哈哈哈哈哈) MUST be preserved
    expect(episodeCodeFromFileName("哈哈哈哈哈 S01E01 先导片.mp4")).toBe("S01E01");
    expect(seasonEpisodeCodeFromFileName("哈哈哈哈哈 S01E01 先导片.mp4", 1)).toBe("S01E01");

    // Full variety 第N期, anime 第N话/話, revision suffix 01v2, and year-boundary stripping
    expect(seasonEpisodeCodeFromFileName("哈哈哈哈哈 第05期.2160p.mp4", 1)).toBe("S01E05");
    expect(episodeCodeFromFileName("咒术回战 第05话.mkv")).toBe("S01E05");
    expect(seasonEpisodeCodeFromFileName("[SubGroup] Anime - 05v2 [1080p].mkv", 1)).toBe("S01E05");
    expect(seasonEpisodeCodeFromFileName("Show 2024 03.mkv", 1)).toBe("S01E03");

    // E001 normalization in both seasonEpisodeCodeFromFileName and inferSeasonFileEpisodeCode
    // while strictly rejecting explicit cross-season S01 files inside Season 2
    expect(seasonEpisodeCodeFromFileName("Show.S02E001.mkv", 2)).toBe("S02E01");
    expect(seasonEpisodeCodeFromFileName("Show.S01E001.mkv", 2)).toBeNull();
    expect(inferSeasonFileEpisodeCode("第001集.mp4", 2, null)).toBe("S02E01");
    expect(inferSeasonFileEpisodeCode("Show.S02E001.mkv", 2, null)).toBe("S02E01");
    // Underscore-delimited quality tokens (`02_2160p_WEB-DL.mp4`, `02_4K_HDR.mp4`)
    expect(seasonEpisodeCodeFromFileName("02_2160p_WEB-DL.mp4", 1)).toBe("S01E02");
    expect(seasonEpisodeCodeFromFileName("02_4K_HDR.mp4", 1)).toBe("S01E02");
  });
});
