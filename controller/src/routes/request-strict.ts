export interface StrictRequestTarget {
  title: string | null;
  artist: string | null;
  specific: boolean;
}

export interface StrictRequestPlan {
  target: StrictRequestTarget | null;
  allowAgent: boolean;
}

const clean = (value: unknown): string =>
  String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');

const artistSegments = (value: unknown): string[] =>
  String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[&+,;/]/g, ' | ')
    .replace(/\b(?:feat(?:uring)?|ft|with|vs|x)\.?\b/g, ' | ')
    .split('|')
    .map((segment) => segment.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' '))
    .filter(Boolean);

function sameText(want: string | null, got: unknown): boolean {
  if (!want) return true;
  return clean(want) === clean(got);
}

function artistMatches(want: string | null, got: unknown): boolean {
  if (!want) return true;
  const wanted = artistSegments(want);
  const actual = artistSegments(got);
  if (!wanted.length || !actual.length) return false;
  if (wanted.length === actual.length && wanted.every((segment, index) => segment === actual[index])) {
    return true;
  }
  // A single requested artist may be one complete credit in a collaboration,
  // but never an arbitrary substring of a descriptive or tribute-band name.
  return wanted.length === 1 && actual.includes(wanted[0]);
}

export function strictRequestTarget(matched: any): StrictRequestTarget {
  const artist = typeof matched?.artist === 'string' && matched.artist.trim()
    ? matched.artist.trim()
    : null;
  const artistKey = clean(artist);
  const title = (typeof matched?.title === 'string' && matched.title.trim() ? matched.title.trim() : null) || (Array.isArray(matched?.search_terms) ? matched.search_terms : [])
    .map((term: unknown) => String(term ?? '').trim())
    .filter(Boolean)
    .find((term: string) => clean(term) !== artistKey) || null;

  return { title, artist, specific: !!(title || artist) };
}

export function strictRequestPlan(enabled: boolean, matched: any): StrictRequestPlan {
  if (!enabled) return { target: null, allowAgent: true };
  // The multilingual parser moves a named similarity seed out of the top-level fields.
  const target = strictRequestTarget(matched?.similarTo ?? matched);
  return { target, allowAgent: !target.specific };
}

export function strictRequestSatisfied(target: StrictRequestTarget | null, track: any): boolean {
  if (!target?.specific) return true;
  if (!track) return false;
  return sameText(target.title, track.title) && artistMatches(target.artist, track.artist);
}

export function pickStrictCandidate(target: StrictRequestTarget | null, candidates: any[]): any | null {
  if (!target?.specific) return null;
  return (candidates || []).find((track) => strictRequestSatisfied(target, track)) || null;
}

export function strictFailureMessage(target: StrictRequestTarget, qobuzEnabled = false): string {
  const sources = qobuzEnabled ? 'the library or Qobuz' : 'the library';
  if (target.title && target.artist) {
    return `Couldn't find "${target.title}" by ${target.artist} in ${sources}.`;
  }
  if (target.title) return `Couldn't find "${target.title}" in ${sources}.`;
  if (target.artist) return `Couldn't find ${target.artist} in ${sources}.`;
  return `Couldn't find an exact match in ${sources}.`;
}
