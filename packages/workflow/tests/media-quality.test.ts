import { describe, expect, it } from "vitest";
import {
  buildQualityEvidence,
  compareReliableQuality,
  decodeQualityEvidence,
  formatQualityBadge,
  parseQualityFromText,
  reliableQualityTier,
  resolutionFromDimensions,
  serializeQualityEvidence,
} from "../src/index.js";

describe("media-quality", () => {
  it("classifies resolution from dimensions including cropped widescreen 4K", () => {
    expect(resolutionFromDimensions(3840, 2160)).toBe("2160p");
    // 仙逆 cropped 2.35:1 4K on Quark
    expect(resolutionFromDimensions(3840, 1632)).toBe("2160p");
    expect(resolutionFromDimensions(1920, 1080)).toBe("1080p");
    expect(resolutionFromDimensions(1920, 800)).toBe("1080p");
    expect(resolutionFromDimensions(1280, 720)).toBe("720p");
    expect(resolutionFromDimensions(720, 480)).toBe("sd");
    expect(resolutionFromDimensions(undefined, undefined)).toBeUndefined();
  });

  it("extracts structured quality evidence from release filenames and round-trips qmeta serialization", () => {
    const ev = buildQualityEvidence({
      originalName: "Renegade.Immortal.S01E05.2023.2160p.WEB-DL.HDR10.H265-GRP.mkv",
    });
    expect(ev).toMatchObject({
      resolution: "2160p",
      source: "webdl",
      hdr: "hdr10",
      codec: "hevc",
      confidence: "filename",
    });
    const encoded = serializeQualityEvidence(ev);
    expect(encoded).toMatch(/^qmeta:\{/);
    expect(decodeQualityEvidence(encoded)).toEqual(ev);
    expect(formatQualityBadge(encoded)).toBe("4K HDR10 WEB-DL");
  });

  it("treats legacy bare preference tags as unknown confidence so they never fabricate superiority", () => {
    for (const legacy of ["4K", "1080p", "720p", "high", "medium", "any", "不限"]) {
      expect(decodeQualityEvidence(legacy)).toBeNull();
      expect(reliableQualityTier(legacy)).toBeNull();
      // Badge still displays legacy text cleanly when present
      expect(formatQualityBadge(legacy)).toBe(legacy);
    }
    // Title-only confidence is also not reliable enough to override drive_order
    const titleOnly = serializeQualityEvidence(parseQualityFromText("仙逆 4K 全集", "title"));
    expect(reliableQualityTier(titleOnly)).toBeNull();
  });

  it("compares evidence-backed quality tiers and falls back to tie (0) when either side is unknown", () => {
    const q4kVerified = serializeQualityEvidence(
      buildQualityEvidence({ width: 3840, height: 1632, originalName: "仙逆 S01E01.mp4" }),
    );
    const q4kWebdl = serializeQualityEvidence(
      buildQualityEvidence({ originalName: "Show.S01E01.2160p.WEB-DL.HDR10.mkv" }),
    );
    const q4kRemux = serializeQualityEvidence(
      buildQualityEvidence({ originalName: "Show.S01E01.2160p.REMUX.HDR10.mkv" }),
    );
    const q4kDvOnly = serializeQualityEvidence(
      buildQualityEvidence({ originalName: "Show.S01E01.2160p.WEB-DL.DV.mkv" }),
    );
    const q4kDvHdr10 = serializeQualityEvidence(
      buildQualityEvidence({ originalName: "Show.S01E01.2160p.WEB-DL.DV.HDR10.mkv" }),
    );
    const q1080p = serializeQualityEvidence(
      buildQualityEvidence({ originalName: "Show.S01E01.1080p.WEB-DL.mkv" }),
    );
    const qCam = serializeQualityEvidence(
      buildQualityEvidence({ originalName: "Movie.2026.1080p.HDTS.枪版.mkv" }),
    );

    // Clear 4K > 1080p
    expect(compareReliableQuality(q4kVerified, q1080p)).toBeLessThan(0);
    expect(compareReliableQuality(q1080p, q4kVerified)).toBeGreaterThan(0);

    // Equivalent 4K tiers tie (caller uses drive_order -> 123 wins)
    expect(compareReliableQuality(q4kVerified, q4kWebdl)).toBe(0);
    expect(compareReliableQuality(q4kWebdl, q4kDvHdr10)).toBe(0);

    // Same resolution: REMUX > WEB-DL
    expect(compareReliableQuality(q4kRemux, q4kWebdl)).toBeLessThan(0);

    // Pure DV without HDR10 fallback loses to compatible HDR10 / 1080p
    expect(compareReliableQuality(q4kDvOnly, q4kWebdl)).toBeGreaterThan(0);
    expect(compareReliableQuality(q4kDvOnly, q1080p)).toBeGreaterThan(0);

    // CAM never beats real release
    expect(compareReliableQuality(qCam, q1080p)).toBeGreaterThan(0);

    // Unknown or legacy bare preference -> always 0 (never guess)
    expect(compareReliableQuality(null, q4kVerified)).toBe(0);
    expect(compareReliableQuality("4K", q1080p)).toBe(0);
    expect(compareReliableQuality(q4kVerified, undefined)).toBe(0);
  });
});
