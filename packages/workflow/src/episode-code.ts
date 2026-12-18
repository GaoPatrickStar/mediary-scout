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

function formatEpisodeCode(seasonNumber: number, episodeNumber: number): string {
  return `S${String(seasonNumber).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")}`;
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

/**
 * The episode-identity contract between storage listings and workflow state:
 * a file is "visible" as an episode exactly when its FILE NAME alone exposes
 * an episode code. Path context (season folders) does not survive moves, so
 * anything the workflow lands in a canonical season directory must carry its
 * code in the name — see the rename step in staging normalization.
 */
export function episodeCodeFromFileName(name: string): string | null {
  if (isNonEpisodeExtraFileName(name) || isMultiEpisodeFileName(name)) {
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
