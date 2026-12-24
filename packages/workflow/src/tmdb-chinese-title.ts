/**
 * Chinese-first title localization and multi-region alias extraction for TMDB responses.
 *
 * When TMDB's `zh-CN` endpoint lacks a Simplified Chinese title (common for Japanese anime,
 * Korean dramas, Hong Kong/Taiwan films, or newly-released foreign works), TMDB falls back
 * to the English or original Japanese/Korean title even though `alternative_titles` or `zh`
 * `translations` (`CN` / `SG` / `HK` / `TW`) carry a proper Chinese title.
 */

export interface TmdbAlternativeTitle {
  country: string;
  title: string;
}

export interface TmdbTranslation {
  country: string;
  language: string;
  title: string;
}

const HAN_RE = /\p{Script=Han}/u;
const KANA_OR_HANGUL_RE = /[\u3040-\u30ff\uac00-\ud7af]/;
const PREFERRED_CHINESE_COUNTRIES = ["CN", "SG", "HK", "TW"] as const;
const MAX_LOCALIZED_ALIASES = 12;

export function containsHan(value: string): boolean {
  return HAN_RE.test(value);
}

export function containsKanaOrHangul(value: string): boolean {
  return KANA_OR_HANGUL_RE.test(value);
}

/**
 * True when a TMDB `zh-CN` title is missing, has no Chinese Han characters, or still
 * contains Japanese Kana / Korean Hangul (meaning TMDB fell back to a non-Chinese title).
 */
export function titleNeedsChineseLocalization(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return true;
  if (!containsHan(trimmed)) return true;
  return containsKanaOrHangul(trimmed);
}

/** True when a candidate title is a clean Chinese title (contains Han, no Kana/Hangul). */
export function isChineseTitleCandidate(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return false;
  return containsHan(trimmed) && !containsKanaOrHangul(trimmed);
}

/**
 * Pick the highest-priority Chinese title from TMDB `alternative_titles` and `translations`
 * in `CN → SG → HK → TW` order, falling back to any `zh` translation if country is omitted.
 */
export function preferredTmdbChineseTitle(
  alternatives: readonly TmdbAlternativeTitle[],
  translations: readonly TmdbTranslation[],
): string | null {
  for (const country of PREFERRED_CHINESE_COUNTRIES) {
    for (const alt of alternatives) {
      if (alt.country.trim().toUpperCase() === country && isChineseTitleCandidate(alt.title)) {
        return alt.title.trim();
      }
    }
    for (const tr of translations) {
      if (
        tr.language.trim().toLowerCase() === "zh" &&
        tr.country.trim().toUpperCase() === country &&
        isChineseTitleCandidate(tr.title)
      ) {
        return tr.title.trim();
      }
    }
  }
  for (const tr of translations) {
    if (tr.language.trim().toLowerCase() === "zh" && isChineseTitleCandidate(tr.title)) {
      return tr.title.trim();
    }
  }
  return null;
}

export interface LocalizedTmdbTitleResult {
  title: string;
  originalTitle: string;
  /** Deduplicated aliases (original title + regional Chinese variants, excluding `title`). */
  aliases: string[];
}

/**
 * Resolve the preferred Chinese display title and deduplicated multi-region aliases
 * from a TMDB movie or TV details payload.
 */
export function resolveLocalizedTmdbTitle(input: {
  title: string;
  originalTitle: string;
  alternatives?: readonly TmdbAlternativeTitle[];
  translations?: readonly TmdbTranslation[];
}): LocalizedTmdbTitleResult {
  const rawTitle = input.title.trim();
  const rawOriginal = input.originalTitle.trim();
  const alternatives = input.alternatives ?? [];
  const translations = input.translations ?? [];

  let finalTitle = rawTitle;
  let finalOriginal = rawOriginal || rawTitle;

  if (titleNeedsChineseLocalization(rawTitle)) {
    const localized = preferredTmdbChineseTitle(alternatives, translations);
    if (localized) {
      if (!finalOriginal) {
        finalOriginal = rawTitle;
      }
      finalTitle = localized;
    }
  }
  if (!finalOriginal) {
    finalOriginal = finalTitle;
  }

  const seen = new Set<string>();
  if (finalTitle) {
    seen.add(finalTitle.toLowerCase());
  }
  const aliases: string[] = [];
  const pushAlias = (candidate: string | undefined) => {
    if (!candidate || aliases.length >= MAX_LOCALIZED_ALIASES) return;
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push(trimmed);
  };

  pushAlias(finalOriginal);
  pushAlias(rawTitle);

  for (const country of PREFERRED_CHINESE_COUNTRIES) {
    for (const alt of alternatives) {
      if (alt.country.trim().toUpperCase() === country && isChineseTitleCandidate(alt.title)) {
        pushAlias(alt.title);
      }
    }
    for (const tr of translations) {
      if (
        tr.language.trim().toLowerCase() === "zh" &&
        tr.country.trim().toUpperCase() === country &&
        isChineseTitleCandidate(tr.title)
      ) {
        pushAlias(tr.title);
      }
    }
  }

  return {
    title: finalTitle,
    originalTitle: finalOriginal,
    aliases,
  };
}
