/** Clearly non-episode extra/trailer/OP/ED markers — never misread their numbers
 *  as main-season episodes (e.g. `PV01.mp4`, `SP02.mkv`, `NCOP1.mkv`, `预告1.mp4`).
 *  Note: intentionally does NOT blacklist 先导 / 加更 because official seasons
 *  (e.g. 哈哈哈哈哈 S01E01) can legitimately include them as numbered episodes. */
const NON_EPISODE_EXTRA_RE =
  /(?:^|[\s._\-[\]()【（])(?:pv\d*|sp\d*|ova\d*|oad\d*|cm\d*|ncop\d*|nced\d*|trailer\d*|teaser\d*|sample\d*|preview\d*|promo\d*|featurette|making[\s._-]*of|behind[\s._-]*the[\s._-]*scenes|deleted[\s._-]*scenes?|bonus|extras?)(?:$|[\s._\-[\]()】）])|(?:预告片?|花絮|片花|特辑|特典|幕后|删减片段|彩蛋)/i;

/** Multi-episode combined video files (e.g. `S01E01-E02`, `S01E01E02`, `E01-E02`, `第1-2集`).
 *  Must NOT be truncated to a single episode name on rename. */
const MULTI_EPISODE_RE =
  /[Ss]\d{1,2}[Ee]\d{1,4}\s*(?:[-~–—]\s*[Ee]?|[Ee])\d{1,4}|(?:^|[^A-Za-z0-9])[Ee][Pp]?\s*\d{1,4}\s*[-~–—]\s*[Ee]?[Pp]?\s*\d{1,4}(?:$|[^A-Za-z0-9])|第\s*\d{1,4}\s*[-~–—]\s*\d{1,4}\s*[集话話期]/i;

/** Variety split-part / special-cut markers (`第05期上`, `第05期下`, `纯享版`, `加更版`) that
 *  do not map 1:1 to a single canonical episode code without official metadata confirmation. */
const VARIETY_SPLIT_PART_RE =
  /第\s*\d{1,4}\s*期\s*[上中下]|(?:上|中|下)\s*(?:期|篇|集)(?:$|[\s._\-[\]()】）])|纯享版|加更版|会员加长|直拍/i;

/** Derivative cuts are not the main episode even when the filename carries an
 *  SxxEyy / continuous episode number. `纯享版` is the common case: a variety
 *  show's clip pack named `Show·纯享版.S01E47.mkv` is not Season 3 Episode 1. */
const DERIVATIVE_CUT_RE = /纯享版?|加更版|会员加长|直拍/i;

function formatEpisodeCode(seasonNumber: number, episodeNumber: number): string {
  return `S${String(seasonNumber).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")}`;
}

/** Official episode identity from TMDB metadata (`episodeNumber` + `name`), used to
 *  confirm variety-show file names that a bare number cannot map: `第3期上` is
 *  S04E05 because the official title for S04E05 is `第3期上：神奇的九寨`, while
 *  `第7期加更` is NOT episode 7 — no official title carries it. */
export interface OfficialEpisodeTitle {
  episodeNumber: number;
  name?: string | null;
}

const CN_NUMERAL_VALUES: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/** `5` / `05` / `五` / `十二` / `二十三` → number. Null when the text is not a
 *  positive number (or exceeds 999). */
export function parseFlexibleEpisodeNumber(text: string): number | null {
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed);
    return value > 0 && value <= 999 ? value : null;
  }
  if (!/^[零一二两三四五六七八九十百]+$/.test(trimmed)) return null;
  let total = 0;
  let current = 0;
  for (const ch of trimmed) {
    if (ch === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else if (ch === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else {
      current = CN_NUMERAL_VALUES[ch] ?? 0;
    }
  }
  total += current;
  return total > 0 && total <= 999 ? total : null;
}

/** Variety issue tag read off a file name: `第3期上` → { issue: 3, part: "上" },
 *  `第7期加更` → { issue: 7, part: null, extra: "加更" },
 *  `第5期花絮特辑` → { issue: 5, part: null, extra: "花絮" }. */
export interface VarietyIssueTag {
  issue: number;
  part: "上" | "中" | "下" | null;
  extra: "加更" | "花絮" | null;
}

function varietyTagKey(tag: VarietyIssueTag): string {
  return `${tag.issue}|${tag.part ?? ""}|${tag.extra ?? ""}`;
}

export function parseVarietyIssueTag(fileName: string | undefined): VarietyIssueTag | null {
  if (!fileName) return null;
  const stem = fileName.replace(/\.[A-Za-z0-9]+$/, "").trim();
  const match = /第\s*([0-9０-９零一二两三四五六七八九十百]{1,4})\s*期/.exec(stem);
  if (!match?.[1]) return null;
  const digits = match[1].replace(/[０-９]/g, (ch) => String("０１２３４５６７８９".indexOf(ch)));
  const issue = parseFlexibleEpisodeNumber(digits);
  if (!issue) return null;
  const after = stem.slice(match.index + match[0].length);
  // A split-part marker only counts when it is not the first character of a word like
  // `上映` / `下午`; a glued title (`第1期上爆笑预警`) still reads as 上.
  const partMatch = /^[\s._\-—]*(上|中|下)(?![映午])/.exec(after);
  const part = (partMatch?.[1] as "上" | "中" | "下" | undefined) ?? null;
  const extra: "加更" | "花絮" | null = /加更/.test(stem)
    ? "加更"
    : /(花絮|片花|特辑|幕后|彩蛋)/.test(stem)
      ? "花絮"
      : null;
  return { issue, part, extra };
}

/** Episode code for a variety split part / extra cut, confirmed by the season's
 *  official episode titles. Returns null whenever the official list does not name
 *  the exact same `第N期` + `上/中/下` (or 加更/花絮) tag — an unconfirmed tag is
 *  never guessed into a main-episode number. Plain `第N期` names keep the legacy
 *  reading and are not handled here. */
export function varietyEpisodeCodeFromOfficialTitles(
  fileName: string | undefined,
  seasonNumber: number,
  officialEpisodes: readonly OfficialEpisodeTitle[] | undefined,
): string | null {
  const tag = parseVarietyIssueTag(fileName);
  if (!tag || (tag.part === null && tag.extra === null)) return null;
  if (!officialEpisodes || officialEpisodes.length === 0) return null;
  const wanted = varietyTagKey(tag);
  for (const episode of officialEpisodes) {
    if (!episode.name) continue;
    if (!Number.isFinite(episode.episodeNumber) || episode.episodeNumber <= 0) continue;
    const officialTag = parseVarietyIssueTag(episode.name);
    if (officialTag && varietyTagKey(officialTag) === wanted) {
      return formatEpisodeCode(seasonNumber, episode.episodeNumber);
    }
  }
  return null;
}

export function isNonEpisodeExtraFileName(fileName: string | undefined): boolean {
  if (!fileName) return false;
  const stem = fileName.replace(/\.[A-Za-z0-9]+$/, "").trim();
  return NON_EPISODE_EXTRA_RE.test(stem);
}

export function isMultiEpisodeFileName(fileName: string | undefined): boolean {
  if (!fileName) return false;
  const stem = fileName.replace(/\.[A-Za-z0-9]+$/, "").trim();
  return MULTI_EPISODE_RE.test(stem);
}

export function isDerivativeCutFileName(fileName: string | undefined): boolean {
  if (!fileName) return false;
  return DERIVATIVE_CUT_RE.test(fileName.replace(/\.[A-Za-z0-9]+$/, "").trim());
}

/**
 * The episode-identity contract between storage listings and workflow state:
 * a file is "visible" as an episode exactly when its FILE NAME alone exposes
 * an episode code. Path context (season folders) does not survive moves, so
 * anything the workflow lands in a canonical season directory must carry its
 * code in the name — see the rename step in staging normalization.
 */
export function episodeCodeFromFileName(name: string): string | null {
  if (isNonEpisodeExtraFileName(name) || isMultiEpisodeFileName(name) || isDerivativeCutFileName(name)) {
    return null;
  }
  // Episode allows up to 4 digits for 1000+ episode anime (One Piece/柯南/蜡笔小新);
  // \d{1,3} truncated "E1050" → "E105".
  const seasonEpisodeMatch = /[Ss](\d{1,2})[Ee](\d{1,4})/.exec(name);
  if (seasonEpisodeMatch?.[1] && seasonEpisodeMatch[2]) {
    const seasonNum = Number(seasonEpisodeMatch[1]);
    const epNum = Number(seasonEpisodeMatch[2]);
    if (epNum > 0) {
      return formatEpisodeCode(seasonNum, epNum);
    }
  }

  // Name-only heuristic: a bare "第N集/话/話" cannot reveal its season, so this
  // reading is only trustworthy for season 1. Files like these landing in
  // other seasons are exactly what the canonical rename step eliminates.
  const chineseEpisodeMatch = /第\s*0*(\d{1,4})\s*[集话話]/.exec(name);
  if (chineseEpisodeMatch?.[1]) {
    const epNum = Number(chineseEpisodeMatch[1]);
    if (epNum > 0) {
      return formatEpisodeCode(1, epNum);
    }
  }

  return null;
}

/**
 * Episode code for a file already placed inside a known `Season NN` directory,
 * when the bare file name may not spell its season (`03_4K.mp4`, `E001 2020…`,
 * `157 4K.mp4`, `第 5 集`, `01v2.mkv`). A name that explicitly names ANOTHER season is
 * misfiled and yields null. Extras (PV/SP/NCOP/花絮), multi-episode files (S01E01-E02),
 * and ambiguous variety split-parts (第05期上/下) yield null so they are never misrenamed.
 */
export function seasonEpisodeCodeFromFileName(
  fileName: string | undefined,
  seasonNumber: number,
): string | null {
  if (!fileName) return null;
  if (isNonEpisodeExtraFileName(fileName) || isMultiEpisodeFileName(fileName)) {
    return null;
  }
  const stem = fileName.replace(/\.[A-Za-z0-9]+$/, "").trim();
  if (VARIETY_SPLIT_PART_RE.test(stem)) {
    return null;
  }
  const named = episodeCodeFromFileName(fileName);
  if (named) {
    const parts = /^S(\d+)E(\d+)$/.exec(named);
    if (!parts) return named;
    const epNum = Number(parts[2]);
    if (Number(parts[1]) === seasonNumber) return formatEpisodeCode(seasonNumber, epNum);
    return /[Ss]\d{1,2}[Ee]\d/.test(fileName) ? null : formatEpisodeCode(seasonNumber, epNum);
  }
  // Full variety episode tag (`第05期`, only when not a split-part/special cut above)
  const chineseIssueMatch = /第\s*0*(\d{1,4})\s*期/.exec(stem);
  if (chineseIssueMatch?.[1]) {
    const epNum = Number(chineseIssueMatch[1]);
    if (epNum > 0) return formatEpisodeCode(seasonNumber, epNum);
  }
  // Strip release revision suffix like `01v2` / `[01v2]` before matching digits.
  const versionCleanedStem = stem.replace(/(?<=\d)[vV]\d(?=$|[^A-Za-z0-9])/g, "");
  const bareDigits = /^0*(\d{1,4})$/.exec(versionCleanedStem);
  if (bareDigits?.[1]) {
    const epNum = Number(bareDigits[1]);
    if (epNum > 0) return formatEpisodeCode(seasonNumber, epNum);
  }
  const epTag = /(?:^|[^A-Za-z0-9])(?:EP?|E)\s*0*(\d{1,4})(?:$|[^A-Za-z0-9])/i.exec(versionCleanedStem);
  if (epTag?.[1]) {
    const epNum = Number(epTag[1]);
    if (epNum > 0) return formatEpisodeCode(seasonNumber, epNum);
  }
  // `38~4K`, `52 4K`, `CZZLZDWS-45`: once the technical tokens are gone, a name
  // left with exactly one number names the episode. Two numbers is a guess — none.
  const numbers = versionCleanedStem
    .replace(/(?<![A-Za-z0-9])\d{3,4}[pi](?![A-Za-z0-9])/gi, " ")
    .replace(/(?<![A-Za-z0-9])\d{1,2}k(?![A-Za-z0-9])/gi, " ")
    .replace(/[hx]\.?26[45]/gi, " ")
    .replace(/\d+(?:\.\d+)?\s*(?:fps|帧|bit)/gi, " ")
    .replace(/\d+\s*audios?/gi, " ")
    .replace(/(?:ddp?|e?ac3|aac|dts(?:-?hd)?(?:\s*ma)?|truehd|atmos|flac|opus)[\s.]*\d\.\d/gi, " ")
    .replace(/(?<!\d)(?:19|20)\d{2}(?!\d)/g, " ")
    .replace(/s\d{1,2}(?!\d)/gi, " ")
    .match(/\d+/g);
  if (numbers?.length === 1 && numbers[0]!.length <= 4) {
    const epNum = Number(numbers[0]);
    if (epNum > 0) return formatEpisodeCode(seasonNumber, epNum);
  }
  return null;
}

/** Canonical landed file name shown by the media library: `标题 SxxEyy.ext`. */
export function canonicalEpisodeFileName(input: {
  title: string;
  episodeCode: string;
  sourceName: string;
}): string {
  const extensionMatch = /\.[A-Za-z0-9]+$/.exec(input.sourceName);
  const extension = (extensionMatch?.[0] ?? "").toLowerCase();
  return `${input.title} ${input.episodeCode}${extension}`;
}

/** Canonical landed movie file name: `标题 (年份).ext` (or `标题.ext` when year is absent). */
export function canonicalMovieFileName(input: {
  title: string;
  year?: number | null;
  sourceName: string;
}): string {
  const extensionMatch = /\.[A-Za-z0-9]+$/.exec(input.sourceName);
  const extension = (extensionMatch?.[0] ?? "").toLowerCase();
  const validYear =
    typeof input.year === "number" && Number.isFinite(input.year) && input.year > 1800 && input.year < 3000
      ? Math.trunc(input.year)
      : null;
  return validYear !== null ? `${input.title} (${validYear})${extension}` : `${input.title}${extension}`;
}
