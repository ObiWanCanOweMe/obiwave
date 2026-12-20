'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAdminAuth } from '@/lib/adminAuth';
import { AsyncResultGeneration } from '@/lib/asyncResultGeneration';
import {
  llmDraftForProviderChange,
  llmForSubmission,
  type LlmProvider,
  type ProviderDrafts,
} from './providerState';
import { fishAudioIssue } from '@/lib/schemas.generated';
import { LLM_ENV_VARS } from '../admin/llm/providerMeta';
import type { MusicSourceView } from '../admin/music/queries';
import { musicFromSaved, musicSaveBody, type WizardMusic } from './wizardMusic';
import { djBrainSettingsPatch, isDjBrainUrl, type DjBrainCheckResult } from '@/lib/djBrain';

// Every step reads and writes through the `set` updater rather than its own
// state, so the Review step can show the whole picture without prop-drilling.
export interface WizardData {
  // Where the music comes from (#692): Navidrome directly, or a source served
  // by the SUB/WAVE music router (Jellyfin, Plex, an installed plugin, or the
  // demo library).
  music: WizardMusic;
  navidrome: { url: string; user: string; pass: string };
  navidromeTest: { ok: boolean | null; msg?: string };

  llm: {
    provider: string;
    model: string;
    apiKey: string;
    baseUrl: string;
    ollamaUrl: string;
  };
  llmTest: { ok: boolean | null; msg?: string };
  // The DJ Brain key's plan includes the studio voice (the brain's answer,
  // read when the LLM step moves on). While true and the LLM is the brain,
  // save wires the voice from the same key and the TTS step shows it as done.
  djBrainVoice: boolean;

  tts: {
    defaultEngine: 'piper' | 'kokoro' | 'cloud' | 'chatterbox' | 'pocket-tts' | 'remote' | 'gemini';
    // Advisory only: the web wizard can't start the tts-heavy sidecar, so this
    // records intent (settings.tts.heavyEnabled) and shows the docker commands.
    heavyEnabled: boolean;
    cloud: { enabled: boolean; provider: string; apiKey: string; model: string; voice: string };
  };

  dj: {
    stationName: string;
    locationName: string;
    // Strings because they back text inputs; parsed and range-checked by the
    // controller's settings.update() on save.
    lat: string;
    lng: string;
    // IANA zone. '' = Auto (server zone), matching the admin sentinel.
    timezone: string;
    frequency: 'silent' | 'quiet' | 'moderate' | 'chatty' | 'aggressive';
    // Who is on the mic: one of the station's personas, by id. '' = not
    // chosen (the roster could not be read), which saves nothing.
    personaId: string;
    // That persona's name, for the summary before going on air.
    personaName: string;
  };
  // The location was offered from the browser's time zone once already; a
  // return to the step never offers it again over what was picked since.
  locationGuessed: boolean;
  // Each persona's own voice slot, by persona id, as the station holds it:
  // the Voice step auditions Kokoro in the chosen DJ's voice. Empty when the
  // roster could not be read.
  personaVoices: Record<string, { engine: string; voice: string }>;
  // The DJ's first line, as the model wrote it in the Brain step's test. The
  // Voice step speaks it; '' until a test answered with one.
  djLine: string;

  // Destined for state/secrets.env, keyed by env-var name to match the
  // controller's allow list.
  apiKeys: Record<string, string>;
}

export const DEFAULT_DATA: WizardData = {
  music: { mode: 'navidrome', sources: [], label: '', saved: null },
  navidrome: { url: '', user: '', pass: '' },
  navidromeTest: { ok: null },
  llm: {
    provider: 'ollama',
    // Ollama's hosted "cloud" model works with a stock install (no local pull)
    // and matches the terminal wizard's default.
    model: 'glm-5.1:cloud',
    apiKey: '',
    baseUrl: '',
    ollamaUrl: 'http://host.docker.internal:11434',
  },
  llmTest: { ok: null },
  djBrainVoice: false,
  tts: {
    defaultEngine: 'piper',
    heavyEnabled: false,
    cloud: { enabled: false, provider: 'openai', apiKey: '', model: 's2.1-pro', voice: '' },
  },
  dj: {
    stationName: 'SUB/WAVE',
    // Punjab (Chandigarh) — operator's home region; coordinates drive weather.
    locationName: 'Punjab',
    lat: '30.7333',
    lng: '76.7794',
    timezone: '',
    frequency: 'moderate',
    personaId: '',
    personaName: '',
  },
  locationGuessed: false,
  personaVoices: {},
  djLine: '',
  apiKeys: {},
};

export type StepId = 'navidrome' | 'llm' | 'tts' | 'dj' | 'review';

// The station is named first: it cannot fail, and every later step speaks of
// the station by that name (the Brain step's test line, the Voice audition).
export const STEP_ORDER: StepId[] = ['dj', 'navidrome', 'llm', 'tts', 'review'];
// A station run by SUB/WAVE Cloud (status.hosted): its box agent manages the
// LLM route and the voice engine, so those steps would only offer choices the
// controller then ignores (setup/hosted.ts).
export const HOSTED_STEP_ORDER: StepId[] = ['dj', 'navidrome', 'review'];

export const STEP_LABELS: Record<StepId, string> = {
  dj: 'Station',
  navidrome: 'Music',
  llm: 'Brain',
  tts: 'Voice',
  review: 'On air',
};

// What each stage of the chain is, in a few words, under its name.
export const STEP_HINTS: Record<StepId, string> = {
  dj: 'name and place',
  navidrome: 'your library',
  llm: 'what the DJ thinks with',
  tts: 'what the DJ sounds like',
  review: 'throw the switch',
};

// AbortSignal timeouts reject with TimeoutError; everything else (refused, DNS,
// CORS/TLS) is a bare "Failed to fetch", so name the controller instead.
function fetchErrorMsg(err: unknown): string {
  if (err instanceof DOMException && err.name === 'TimeoutError') {
    return 'timed out — the controller did not respond';
  }
  const m = err instanceof Error ? err.message : '';
  return `could not reach the controller${m ? ` (${m})` : ''}`;
}

// The station's saved name, place and persona, as GET /settings answers.
interface SavedStation {
  station?: string;
  timezone?: string;
  activePersonaId?: string;
  weather?: { locationName?: string; lat?: number | string; lng?: number | string };
  llm?: { provider?: string; model?: string; baseUrl?: string; ollamaUrl?: string };
  tts?: { defaultEngine?: string; heavyEnabled?: boolean };
  personas?: { id?: string; tts?: { engine?: string; voice?: string } }[];
}

/** The Kokoro voice the DJ with this slot speaks in when the station's voice
 * is Kokoro: the slot's own voice when it follows the station's engine or
 * names Kokoro itself (schemas/persona.ts resolvePersonaVoiceSlot), and
 * otherwise none, which is the engine's default. */
export function kokoroVoiceOf(slot: { engine: string; voice: string } | undefined): string {
  if (!slot || !slot.voice) return '';
  return slot.engine === 'inherit' || slot.engine === 'kokoro' ? slot.voice : '';
}

const WIZARD_ENGINES: readonly WizardData['tts']['defaultEngine'][] = ['piper', 'kokoro', 'cloud', 'chatterbox', 'pocket-tts', 'remote', 'gemini'];

/** A passed Navidrome test in a line: the server, and how much music is
 * behind it when the server said. */
export function connectedLine(j: { serverType?: string; serverVersion?: string; tracks?: number }): string {
  const server = `${j.serverType || 'Subsonic'} v${j.serverVersion || ''}`.trim();
  if (typeof j.tracks !== 'number') return server;
  return `${server} · ${j.tracks.toLocaleString('en-US')} ${j.tracks === 1 ? 'track' : 'tracks'}`;
}

/** A model's test answer as a line to show and speak: its wrapping quotes
 * off, and nothing at all for an answer too short to be a sentence (a model
 * that said only "OK"). */
export function spokenLine(sample: unknown): string {
  const line = String(sample ?? '').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
  return line.split(/\s+/).length >= 3 ? line : '';
}

/** What the Voice step speaks: the model's own line, or a plain ident. */
export function auditionLine(djLine: string, stationName: string): string {
  return djLine || `You're listening to ${stationName.trim() || 'SUB/WAVE'}.`;
}

/** Where the wizard opens: the stage named, when this station's wizard has
 * it, with every stage before it open to go back to; the first otherwise. */
export function openingStep(steps: readonly StepId[], startAt: string | null | undefined): number {
  const i = steps.indexOf(startAt as StepId);
  return i > 0 ? i : 0;
}

/** `fresh`: setup has never been finished on this station, so the wizard may
 * offer guesses (the location from the browser's time zone) over defaults.
 * `startAt`: a stage to open on (`/onboarding?rerun=1&step=llm`), for a
 * station whose earlier stages were answered somewhere else: the desktop app
 * asks the name and the music while the station downloads. */
export function useWizard(hosted = false, fresh = false, startAt: string | null = null) {
  const auth = useAdminAuth();
  const [data, setData] = useState<WizardData>(DEFAULT_DATA);
  const llmTestGeneration = useRef(new AsyncResultGeneration());
  const llmDiscoveryGeneration = useRef(new AsyncResultGeneration());
  const providerDrafts = useRef<ProviderDrafts>({});
  const [stepIdx, setStepIdx] = useState(() => openingStep(hosted ? HOSTED_STEP_ORDER : STEP_ORDER, startAt));
  // The furthest step reached, so the chain lets a finished stage be reopened
  // and never a stage ahead of the one being worked on.
  const [reached, setReached] = useState(() => openingStep(hosted ? HOSTED_STEP_ORDER : STEP_ORDER, startAt));
  // The saved station was read (or could not be): the Station step waits for
  // this before it offers a guess, so a guess never lands under a saved value.
  const [stationRead, setStationRead] = useState(false);

  // A re-run opens on what the station is called and where it is now; before
  // this the wizard opened on its own defaults and a save renamed the station.
  useEffect(() => {
    if (!auth.auth) return;
    let live = true;
    (async () => {
      try {
        const r = await auth.adminFetch('/settings', { signal: AbortSignal.timeout(20000) });
        if (!r.ok) return;
        // GET /settings answers the stored settings under `values`.
        const saved = ((await r.json()) as { values?: SavedStation }).values ?? {};
        if (!live) return;
        // A station never set up holds the controller's defaults, not a
        // choice: the wizard opens on its own there (the stock Ollama model).
        const llm = fresh ? undefined : saved.llm;
        const engine = fresh ? undefined : WIZARD_ENGINES.find((e) => e === saved.tts?.defaultEngine);
        const personaVoices: WizardData['personaVoices'] = {};
        for (const p of Array.isArray(saved.personas) ? saved.personas : []) {
          if (typeof p?.id !== 'string' || !p.id) continue;
          personaVoices[p.id] = {
            engine: typeof p.tts?.engine === 'string' ? p.tts.engine : '',
            voice: typeof p.tts?.voice === 'string' ? p.tts.voice : '',
          };
        }
        setData((d) => ({
          ...d,
          personaVoices,
          // The model and the voice the station runs on now, so going through
          // a re-run to change one thing leaves the others as they are. Keys
          // are never read back: a blank key field saves nothing.
          ...(llm && typeof llm.provider === 'string' && llm.provider && typeof llm.model === 'string' && llm.model
            ? {
              llm: {
                ...d.llm,
                provider: llm.provider,
                model: llm.model,
                baseUrl: typeof llm.baseUrl === 'string' ? llm.baseUrl : '',
                ollamaUrl: typeof llm.ollamaUrl === 'string' && llm.ollamaUrl ? llm.ollamaUrl : d.llm.ollamaUrl,
              },
            }
            : {}),
          ...(engine
            ? { tts: { ...d.tts, defaultEngine: engine, heavyEnabled: saved.tts?.heavyEnabled === true || d.tts.heavyEnabled } }
            : {}),
          dj: {
            ...d.dj,
            stationName: typeof saved.station === 'string' && saved.station ? saved.station : d.dj.stationName,
            timezone: typeof saved.timezone === 'string' ? saved.timezone : d.dj.timezone,
            personaId: typeof saved.activePersonaId === 'string' ? saved.activePersonaId : d.dj.personaId,
            ...(saved.weather && saved.weather.lat != null && saved.weather.lng != null
              ? {
                locationName: String(saved.weather.locationName ?? d.dj.locationName),
                lat: String(saved.weather.lat),
                lng: String(saved.weather.lng),
              }
              : {}),
          },
        }));
      } catch {
        // The wizard still works, on its defaults.
      } finally {
        if (live) setStationRead(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [auth, fresh]);

  const { auth: token, adminFetch } = auth;
  const [musicSource, setMusicSource] = useState<{
    token: string;
    view?: MusicSourceView;
    error?: string;
  } | null>(null);

  // Read the saved selection and plugin manifests together after sign-in.
  useEffect(() => {
    if (!token) return;
    const abort = new AbortController();
    void (async () => {
      try {
        const r = await adminFetch('/settings/music-source', {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]),
        });
        if (!r.ok) throw new Error(`controller returned HTTP ${r.status}`);
        const view = (await r.json()) as MusicSourceView;
        if (abort.signal.aborted) return;
        const first = view.sources?.[0]?.plugin ?? '';
        const label = view.router?.plugins.find((p) => p.name === first)?.label ?? first;
        setData((d) => ({ ...d, music: musicFromSaved(d.music, view, label) }));
        setMusicSource({ token, view });
      } catch (err) {
        if (!abort.signal.aborted) {
          setMusicSource({ token, error: err instanceof Error ? err.message : 'could not reach the controller' });
        }
      }
    })();
    return () => abort.abort();
  }, [adminFetch, token]);

  const steps = hosted ? HOSTED_STEP_ORDER : STEP_ORDER;
  const step = steps[stepIdx];
  const next = useCallback(() => {
    setStepIdx(i => {
      const to = Math.min(i + 1, steps.length - 1);
      setReached(r => Math.max(r, to));
      return to;
    });
  }, [steps]);
  const back = useCallback(() => setStepIdx(i => Math.max(i - 1, 0)), []);
  const goto = useCallback((id: StepId) => {
    const i = steps.indexOf(id);
    if (i >= 0 && i <= reached) setStepIdx(i);
  }, [steps, reached]);

  // Provider drafts outlive the LLM step's RHF instance, so Back/Next and
  // provider switches never reuse another provider's URL or bearer and never
  // discard the draft the operator typed for a provider they return to.
  const changeLlmProvider = useCallback((
    current: WizardData['llm'],
    nextProvider: LlmProvider,
  ): WizardData['llm'] => {
    const changed = llmDraftForProviderChange(current, nextProvider, providerDrafts.current);
    providerDrafts.current = changed.drafts;
    llmDiscoveryGeneration.current.invalidate();
    llmTestGeneration.current.invalidate();
    return changed.llm;
  }, []);

  const patch = useCallback((p: Partial<WizardData> | ((d: WizardData) => Partial<WizardData>)) => {
    setData(d => {
      const incoming = typeof p === 'function' ? p(d) : p;
      const next = { ...d, ...incoming };
      if (
        next.llm.provider !== d.llm.provider
        || next.llm.apiKey !== d.llm.apiKey
        || next.llm.baseUrl !== d.llm.baseUrl
        || next.llm.ollamaUrl !== d.llm.ollamaUrl
      ) {
        llmDiscoveryGeneration.current.invalidate();
      }
      if (
        next.llm.provider !== d.llm.provider
        || next.llm.model !== d.llm.model
        || next.llm.apiKey !== d.llm.apiKey
        || next.llm.baseUrl !== d.llm.baseUrl
        || next.llm.ollamaUrl !== d.llm.ollamaUrl
      ) {
        llmTestGeneration.current.invalidate();
      }
      return next;
    });
  }, []);

  // Tests use live form values because wizard data updates only on Next. Catch failures into the
  // result pill to clear the testing state.
  const testNavidrome = useCallback(async (creds: WizardData['navidrome']) => {
    // 15s: clears the 5s server-side Subsonic probe; the hop has no default.
    try {
      const r = await auth.adminFetch('/onboarding/test-navidrome', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(creds),
        signal: AbortSignal.timeout(15000),
      });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; serverType?: string; serverVersion?: string; tracks?: number; error?: string };
      const result = { ok: !!j.ok, msg: j.ok ? connectedLine(j) : (j.error || `controller returned HTTP ${r.status}`) };
      patch({ navidromeTest: result });
      return result;
    } catch (err: unknown) {
      const result = { ok: false, msg: fetchErrorMsg(err) };
      patch({ navidromeTest: result });
      return result;
    }
  }, [auth, patch]);

  // The test asks for the DJ's first line on this station; `station` is the
  // name as the Station step has it (the wizard commits a step on Next).
  const testLlm = useCallback(async (values: WizardData['llm']) => {
    // 60s client cap sits just above the controller's 45s generateText abort,
    // so a slow/unreachable model surfaces the server's error rather than a
    // bare client timeout — and the button can never hang forever.
    const generation = llmTestGeneration.current.begin();
    try {
      const r = await auth.adminFetch('/onboarding/test-llm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...values, station: data.dj.stationName }),
        signal: AbortSignal.timeout(60000),
      });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; sample?: string; error?: string };
      const line = j.ok ? spokenLine(j.sample) : '';
      const result = { ok: !!j.ok, msg: j.ok ? (line || 'the model answered') : (j.error || `controller returned HTTP ${r.status}`) };
      // An answer with no line clears the last one: it was another model's.
      if (llmTestGeneration.current.isCurrent(generation)) patch({ llmTest: result, ...(j.ok ? { djLine: line } : {}) });
      return result;
    } catch (err: unknown) {
      const result = { ok: false, msg: fetchErrorMsg(err) };
      if (llmTestGeneration.current.isCurrent(generation)) patch({ llmTest: result });
      return result;
    }
  }, [auth, patch, data.dj.stationName]);

  // What a DJ Brain key includes. Never throws.
  const checkDjBrain = useCallback(async (baseUrl: string, apiKey: string): Promise<DjBrainCheckResult> => {
    try {
      const r = await auth.adminFetch('/settings/dj-brain/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ baseUrl, apiKey, leg: 'onboarding' }),
        signal: AbortSignal.timeout(15000),
      });
      const j = (await r.json().catch(() => ({}))) as Partial<DjBrainCheckResult>;
      return { ok: !!j.ok, voice: !!j.voice, message: j.message || `controller returned HTTP ${r.status}`, latencyMs: j.latencyMs ?? 0 };
    } catch (err: unknown) {
      return { ok: false, voice: false, message: fetchErrorMsg(err), latencyMs: 0 };
    }
  }, [auth]);

  // Probe a custom endpoint for its loaded model list so the operator can pick
  // the model instead of typing it. LiteLLM resolves a blank URL from the
  // controller environment; openai-compatible still requires an explicit URL.
  const discoverCustomModels = useCallback(async () => {
    const generation = llmDiscoveryGeneration.current.begin();
    const r = await auth.adminFetch('/settings/llm/models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        owner: 'chat',
        provider: data.llm.provider,
        leg: 'onboarding',
        baseUrl: data.llm.baseUrl,
        apiKey: data.llm.apiKey,
      }),
    });
    const j = (await r.json().catch(() => ({}))) as {
      ok?: boolean;
      models?: string[];
      error?: string;
    };
    if (!llmDiscoveryGeneration.current.isCurrent(generation)) {
      return { reachable: false, models: [], error: undefined };
    }
    return { reachable: !!j.ok, models: j.models || [], error: j.error };
  }, [auth, data.llm.provider, data.llm.baseUrl, data.llm.apiKey]);

  const save = useCallback(async () => {
    const apiKeys: Record<string, string> = { ...data.apiKeys };
    if (data.llm.apiKey) {
      const k = LLM_ENV_VARS[data.llm.provider] ?? '';
      if (k) apiKeys[k] = data.llm.apiKey;
    }
    if (data.tts.cloud.enabled && data.tts.cloud.apiKey) {
      const k =
        data.tts.cloud.provider === 'openai' ? 'OPENAI_API_KEY' :
        data.tts.cloud.provider === 'elevenlabs' ? 'ELEVENLABS_API_KEY' :
        data.tts.cloud.provider === 'fish-audio' ? 'FISH_API_KEY' : '';
      if (k) apiKeys[k] = data.tts.cloud.apiKey;
    }
    // The key may come from the root environment, so fishAudioIssue judges only
    // the fields the wizard must persist. Same helper the controller's save runs.
    const fishIssue = fishAudioIssue(data.tts.cloud);
    if (fishIssue) return { ok: false, error: fishIssue };

    // A DJ Brain key with the studio voice wires the LLM and the voice from
    // one key, the same patch Settings → DJ Brain saves.
    const brainVoice = data.djBrainVoice
      && data.llm.provider === 'openai-compatible'
      && isDjBrainUrl(data.llm.baseUrl);
    const brainTts = brainVoice
      ? djBrainSettingsPatch({
        baseUrl: data.llm.baseUrl,
        token: data.llm.apiKey,
        chatModel: data.llm.model,
        voice: true,
        stationEngine: 'piper',
      }).tts
      : undefined;

    const body = {
      ...musicSaveBody(data.music, data.navidrome),
      llm: llmForSubmission(data.llm),
      tts: brainTts ? { ...brainTts, heavyEnabled: data.tts.heavyEnabled } : {
        defaultEngine: data.tts.defaultEngine,
        heavyEnabled: data.tts.heavyEnabled,
        cloud: data.tts.cloud.enabled
          ? {
            enabled: true,
            provider: data.tts.cloud.provider,
            ...(data.tts.cloud.provider === 'fish-audio'
              ? { model: data.tts.cloud.model.trim(), voice: data.tts.cloud.voice.trim() }
              : {}),
          }
          : { enabled: false },
      },
      weather: { locationName: data.dj.locationName, lat: data.dj.lat, lng: data.dj.lng },
      station: data.dj.stationName,
      // '' = Auto; sent so a picked city's zone reaches settings.update().
      timezone: data.dj.timezone,
      activePersonaId: data.dj.personaId,
      apiKeys,
    };
    // Hosted: never send the LLM, the voice engine or provider keys. The box
    // agent owns them, and the controller drops them anyway.
    const { llm: _llm, tts: _tts, apiKeys: _keys, ...hostedBody } = body;
    const r = await auth.adminFetch('/onboarding/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(hosted ? hostedBody : body),
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    return { ok: !!j.ok, error: j.error };
  }, [auth, data, hosted]);

  return {
    auth,
    data,
    patch,
    hosted,
    musicSource: musicSource?.token === token ? musicSource : null,
    fresh,
    stationRead,
    reached,
    steps,
    step,
    stepIdx,
    next,
    back,
    goto,
    changeLlmProvider,
    testNavidrome,
    testLlm,
    discoverCustomModels,
    checkDjBrain,
    save,
  };
}

export type WizardController = ReturnType<typeof useWizard>;
