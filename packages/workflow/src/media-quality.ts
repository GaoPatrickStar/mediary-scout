/**
 * Structured media quality metadata parsed from original filenames / candidate titles /
 * verified drive metadata — used for quality-first Virtual Emby default source sorting
 * (tie-breaking on `drive_order`, keeping unknown quality as unknown rather than low).
 */

export type QualityResolution = "2160p" | "1080p" | "720p" | "sd";
export type QualitySourceType = "remux" | "bluray" | "webdl" | "webrip" | "hdtv" | "cam";
export type QualityHdrType = "hdr10plus" | "dv_hdr10" | "hdr10" | "hlg" | "dv_only" | "sdr";
export type QualityConfidence = "verified" | "filename" | "title" | "unknown";

export interface QualityEvidence {
  resolution?: QualityResolution;
  source?: QualitySourceType;
  hdr?: QualityHdrType;
  codec?: string;
  width?: number;
  height?: number;
  originalName?: string;
  confidence: QualityConfidence;
}

const QUALITY_JSON_PREFIX = "qmeta:";

/** Parse a resolution tier from real media dimensions (handling cropped widescreen 4K
 *  such as 3840x1632 as well as full 3840x2160). */
export function resolutionFromDimensions(width?: number, height?: number): QualityResolution | undefined {
  const w = typeof width === "number" && Number.isFinite(width) && width > 0 ? width : 0;
  const h = typeof height === "number" && Number.isFinite(height) && height > 0 ? height : 0;
  if (w === 0 && h === 0) return undefined;
  if (w >= 3600 || h >= 2000) return "2160p";
  if (w >= 1800 || h >= 1000) return "1080p";
  if (w >= 1200 || h >= 680) return "720p";
  return "sd";
}

/** Extract quality clues from an original release filename or candidate title. */
export function parseQualityFromText(
  text: string | null | undefined,
  confidence: "filename" | "title" = "filename",
): QualityEvidence | null {
  if (!text) return null;
  const raw = text.trim();
  if (!raw) return null;

  let resolution: QualityResolution | undefined;
  if (/(?:^|[^A-Za-z0-9])(?:2160p|4k|uhd)(?:$|[^A-Za-z0-9])/i.test(raw) || /\b3840[x×]\d{3,4}\b/i.test(raw)) {
    resolution = "2160p";
  } else if (/(?:^|[^A-Za-z0-9])(?:1080[pi]|fhd)(?:$|[^A-Za-z0-9])/i.test(raw) || /\b1920[x×]\d{3,4}\b/i.test(raw)) {
    resolution = "1080p";
  } else if (/(?:^|[^A-Za-z0-9])720p(?:$|[^A-Za-z0-9])/i.test(raw) || /\b1280[x×]\d{3,4}\b/i.test(raw)) {
    resolution = "720p";
  } else if (/(?:^|[^A-Za-z0-9])(?:480p|540p|576p)(?:$|[^A-Za-z0-9])/i.test(raw)) {
    resolution = "sd";
  }

  let source: QualitySourceType | undefined;
  if (/(?:^|[^A-Za-z0-9])remux(?:$|[^A-Za-z0-9])/i.test(raw)) {
    source = "remux";
  } else if (/(?:^|[^A-Za-z0-9])(?:blu-?ray|bdrip|bdremux)(?:$|[^A-Za-z0-9])|蓝光/i.test(raw)) {
    source = "bluray";
  } else if (/(?:^|[^A-Za-z0-9])web-?dl(?:$|[^A-Za-z0-9])/i.test(raw)) {
    source = "webdl";
  } else if (/(?:^|[^A-Za-z0-9])webrip(?:$|[^A-Za-z0-9])/i.test(raw)) {
    source = "webrip";
  } else if (/(?:^|[^A-Za-z0-9])hdtv(?:$|[^A-Za-z0-9])/i.test(raw)) {
    source = "hdtv";
  } else if (/(?:^|[^A-Za-z0-9])(?:hdts|telesync|hdcam|camrip|tc)(?:$|[^A-Za-z0-9])|枪版|抢先版/i.test(raw)) {
    source = "cam";
  }

  const hasDv = /(?:^|[^A-Za-z0-9])(?:dv|dovi|dolby[\s._-]*vision)(?:$|[^A-Za-z0-9])|杜比视界/i.test(raw);
  const hasHdr10Plus = /(?:^|[^A-Za-z0-9])hdr10\+|hdr10plus(?:$|[^A-Za-z0-9])/i.test(raw);
  const hasHdr10 = /(?:^|[^A-Za-z0-9])hdr10?(?:$|[^A-Za-z0-9])/i.test(raw);
  const hasHlg = /(?:^|[^A-Za-z0-9])hlg(?:$|[^A-Za-z0-9])/i.test(raw);

  let hdr: QualityHdrType | undefined;
  if (hasDv && (hasHdr10 || hasHdr10Plus)) {
    hdr = "dv_hdr10";
  } else if (hasHdr10Plus) {
    hdr = "hdr10plus";
  } else if (hasHdr10) {
    hdr = "hdr10";
  } else if (hasHlg) {
    hdr = "hlg";
  } else if (hasDv) {
    hdr = "dv_only";
  }

  let codec: string | undefined;
  if (/(?:^|[^A-Za-z0-9])(?:av1)(?:$|[^A-Za-z0-9])/i.test(raw)) {
    codec = "av1";
  } else if (/(?:^|[^A-Za-z0-9])(?:h\.?265|x265|hevc)(?:$|[^A-Za-z0-9])/i.test(raw)) {
    codec = "hevc";
  } else if (/(?:^|[^A-Za-z0-9])(?:h\.?264|x264|avc)(?:$|[^A-Za-z0-9])/i.test(raw)) {
    codec = "h264";
  }

  if (!resolution && !source && !hdr && !codec) {
    return null;
  }
  return {
    ...(resolution ? { resolution } : {}),
    ...(source ? { source } : {}),
    ...(hdr ? { hdr } : {}),
    ...(codec ? { codec } : {}),
    confidence,
  };
}

/** Merge a verified or parsed quality evidence with original filename context. */
export function buildQualityEvidence(input: {
  originalName?: string | null;
  candidateTitle?: string | null;
  width?: number;
  height?: number;
}): QualityEvidence | null {
  const fromDim = resolutionFromDimensions(input.width, input.height);
  const fromFile = parseQualityFromText(input.originalName, "filename");
  const fromTitle = parseQualityFromText(input.candidateTitle, "title");

  if (!fromDim && !fromFile && !fromTitle) return null;

  const resolution = fromDim ?? fromFile?.resolution ?? fromTitle?.resolution;
  const source = fromFile?.source ?? fromTitle?.source;
  const hdr = fromFile?.hdr ?? fromTitle?.hdr;
  const codec = fromFile?.codec ?? fromTitle?.codec;
  const confidence: QualityConfidence = fromDim
    ? "verified"
    : fromFile
      ? "filename"
      : "title";

  const trimmedName = input.originalName?.trim();
  return {
    ...(resolution ? { resolution } : {}),
    ...(source ? { source } : {}),
    ...(hdr ? { hdr } : {}),
    ...(codec ? { codec } : {}),
    ...(fromDim && input.width ? { width: Math.trunc(input.width) } : {}),
    ...(fromDim && input.height ? { height: Math.trunc(input.height) } : {}),
    ...(trimmedName ? { originalName: trimmedName.slice(0, 240) } : {}),
    confidence,
  };
}

/** Encode structured quality evidence into the `episode_copies.quality` column while
 *  staying backward-compatible with legacy plain strings (e.g. `"4K"`, `"1080p"`). */
export function serializeQualityEvidence(evidence: QualityEvidence | null | undefined): string | null {
  if (!evidence) return null;
  if (!evidence.resolution && !evidence.source && !evidence.hdr && !evidence.codec && !evidence.originalName) {
    return null;
  }
  return `${QUALITY_JSON_PREFIX}${JSON.stringify(evidence)}`;
}

/** Decode `episode_copies.quality` — handles both new `qmeta:{...}` payloads and legacy
 *  plain strings like `"4K"` / `"2160p WEB-DL"` (legacy plain labels stay low-confidence
 *  `"title"` so a manual preference label like `"4K"` never overrides real evidence). */
export function decodeQualityEvidence(raw: string | null | undefined): QualityEvidence | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(QUALITY_JSON_PREFIX)) {
    try {
      const parsed = JSON.parse(trimmed.slice(QUALITY_JSON_PREFIX.length)) as Partial<QualityEvidence>;
      if (!parsed || typeof parsed !== "object") return null;
      const confidence: QualityConfidence =
        parsed.confidence === "verified" ||
        parsed.confidence === "filename" ||
        parsed.confidence === "title"
          ? parsed.confidence
          : "unknown";
      return {
        ...(parsed.resolution ? { resolution: parsed.resolution } : {}),
        ...(parsed.source ? { source: parsed.source } : {}),
        ...(parsed.hdr ? { hdr: parsed.hdr } : {}),
        ...(parsed.codec ? { codec: parsed.codec } : {}),
        ...(typeof parsed.width === "number" ? { width: parsed.width } : {}),
        ...(typeof parsed.height === "number" ? { height: parsed.height } : {}),
        ...(typeof parsed.originalName === "string" ? { originalName: parsed.originalName } : {}),
        confidence,
      };
    } catch {
      return null;
    }
  }
  // Legacy plain text (e.g. backfill wrote season.qualityPreference = "4K").
  // Treat bare preference tags as unknown confidence so they never fabricate quality superiority.
  if (/^(?:4k|1080p|720p|high|medium|any|不限)$/i.test(trimmed)) {
    return null;
  }
  return parseQualityFromText(trimmed, "title");
}

/** Human-readable concise label for Virtual Emby MediaSources[].Name (e.g. `4K HDR10 WEB-DL`). */
export function formatQualityBadge(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith(QUALITY_JSON_PREFIX)) {
    return trimmed;
  }
  const ev = decodeQualityEvidence(trimmed);
  if (!ev) return null;
  const parts: string[] = [];
  if (ev.resolution === "2160p") parts.push("4K");
  else if (ev.resolution === "1080p") parts.push("1080p");
  else if (ev.resolution === "720p") parts.push("720p");
  else if (ev.resolution === "sd") parts.push("SD");

  if (ev.hdr === "hdr10plus") parts.push("HDR10+");
  else if (ev.hdr === "dv_hdr10") parts.push("DV/HDR10");
  else if (ev.hdr === "hdr10") parts.push("HDR10");
  else if (ev.hdr === "hlg") parts.push("HLG");
  else if (ev.hdr === "dv_only") parts.push("DV");

  if (ev.source === "remux") parts.push("REMUX");
  else if (ev.source === "bluray") parts.push("BluRay");
  else if (ev.source === "webdl") parts.push("WEB-DL");
  else if (ev.source === "webrip") parts.push("WEBRip");
  else if (ev.source === "hdtv") parts.push("HDTV");
  else if (ev.source === "cam") parts.push("CAM");

  return parts.length > 0 ? parts.join(" ") : null;
}

const RESOLUTION_RANK: Record<QualityResolution, number> = {
  "2160p": 400,
  "1080p": 300,
  "720p": 200,
  sd: 100,
};

const SOURCE_TIER: Record<QualitySourceType, number> = {
  remux: 4,
  bluray: 3,
  webdl: 2,
  webrip: 2,
  hdtv: 2,
  cam: 0,
};

/**
 * Compute a reliable quality tier score ONLY when the evidence is trustworthy
 * (`verified` or `filename`, with a known resolution). Returns `null` when quality is
 * unknown or only a weak/unverified label — callers MUST treat `null` as "cannot prove
 * superiority" and fall back to `drive_order` (123 first) rather than guessing.
 */
export function reliableQualityTier(raw: string | null | undefined): {
  resolutionRank: number;
  sourceTier: number;
  dvOnlyPenalty: boolean;
} | null {
  const ev = decodeQualityEvidence(raw);
  if (!ev) return null;
  if (ev.confidence !== "verified" && ev.confidence !== "filename") {
    return null;
  }
  if (!ev.resolution) return null;
  const resolutionRank = RESOLUTION_RANK[ev.resolution];
  const sourceTier = ev.source ? SOURCE_TIER[ev.source] : 2;
  return {
    resolutionRank,
    sourceTier,
    dvOnlyPenalty: ev.hdr === "dv_only",
  };
}

/**
 * Compare two copies strictly on evidence-backed quality (strict weak ordering when
 * both copies have reliable quality).
 * Returns:
 *  - negative if `a` is provably higher quality than `b`
 *  - positive if `b` is provably higher quality than `a`
 *  - `0` if equal tier OR either side has unknown/unverified quality (caller falls back to `drive_order`).
 */
export function compareReliableQuality(
  qualityA: string | null | undefined,
  qualityB: string | null | undefined,
): number {
  const tierA = reliableQualityTier(qualityA);
  const tierB = reliableQualityTier(qualityB);
  if (!tierA || !tierB) return 0;

  // Pure DV without HDR10 fallback layer may fail on incompatible players; do not promote
  // it over compatible SDR/HDR10 copies by default.
  if (tierA.dvOnlyPenalty !== tierB.dvOnlyPenalty) {
    return tierA.dvOnlyPenalty ? 1 : -1;
  }
  // Never let a CAM/TS outrank a real release regardless of nominal resolution label.
  const camA = tierA.sourceTier === 0;
  const camB = tierB.sourceTier === 0;
  if (camA !== camB) {
    return camA ? 1 : -1;
  }
  if (tierA.resolutionRank !== tierB.resolutionRank) {
    return tierB.resolutionRank - tierA.resolutionRank;
  }
  if (tierA.sourceTier !== tierB.sourceTier) {
    return tierB.sourceTier - tierA.sourceTier;
  }
  return 0;
}
