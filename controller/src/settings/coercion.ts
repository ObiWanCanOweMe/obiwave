import { SHORTLIST_PASSES_BOUNDS } from '../schemas/settings.js';

// Integer clamp shared by the settings.requests load()/update() coercions
// below — round, then clamp into [min, max]; a non-finite input (missing,
// non-numeric, hand-edited junk) falls back to `def` rather than NaN.
export const intIn = (v: unknown, def: number, min: number, max: number) => {
  // A CLEARED field is absent, not zero. `Number(null)`, `Number('')`,
  // `Number('  ')`, `Number(false)` and `Number([])` are ALL 0 — finite — so
  // without this guard an emptied admin input (parseInt('') → NaN → JSON null
  // on the wire) clamped to `min` and silently committed that field's FLOOR:
  // clearing the station hourly cap set it to 5/hour and closed the request
  // line for everyone, with the form redisplaying 5 as though the operator had
  // typed it. Only a string that actually contains a number, or a real number,
  // is a value — anything else (including the CLI/API patch surface's own
  // spellings of "unset") falls back to `def`.
  if (typeof v === 'string') {
    if (!v.trim()) return def;
  } else if (typeof v !== 'number' && typeof v !== 'bigint') {
    return def;
  }
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
};

// `settingsIntLike` is parseInt-based on the strict save path. Keep the cold
// load in the same numeric family, but repair a hand-edited out-of-range value
// to the nearest bound instead of ever wedging controller startup.
export const parsedIntIn = (
  v: unknown,
  def: number,
  bounds: { min: number; max: number },
) => {
  const n = parseInt(v as string, 10);
  return Number.isFinite(n) ? Math.min(bounds.max, Math.max(bounds.min, n)) : def;
};

// Unlike Agentic discoverySteps, zero has no useful meaning for controller-led
// shortlist construction: one pass is the smallest real shortlist.
export const clampShortlistPasses = (v: unknown, def: number) => intIn(v, def, SHORTLIST_PASSES_BOUNDS.min, SHORTLIST_PASSES_BOUNDS.max);

// The three route choices that replaced the single legacy `pickerAgent`
// toggle. Anything else stored under these keys is treated as ABSENT rather
// than as a choice, so a hand-edited or truncated value falls back to the
// legacy toggle exactly as a missing one does.
// compatibleMode as loaded. A valid stored value wins; a stored block that
// lacks the key was written before 'auto' existed, so it keeps 'local' and an
// upgraded station is driven exactly as before; no block at all is a new
// station, which takes the default.
export const storedCompatibleMode = (v: unknown, blockStored: boolean, fallback: 'local' | 'hosted' | 'auto'): 'local' | 'hosted' | 'auto' =>
  v === 'local' || v === 'hosted' || v === 'auto' ? v : blockStored ? 'local' : fallback;

export const storedTrackSelection = (v: unknown): 'agentic' | 'shortlist' | undefined =>
  v === 'agentic' || v === 'shortlist' ? v : undefined;
export const storedRuntime = (v: unknown): 'agentic' | 'direct' | undefined =>
  v === 'agentic' || v === 'direct' ? v : undefined;
