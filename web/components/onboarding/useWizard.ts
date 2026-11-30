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
  };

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
  },
  apiKeys: {},
};

export type StepId = 'navidrome' | 'llm' | 'tts' | 'dj' | 'review';

export const STEP_ORDER: StepId[] = ['navidrome', 'llm', 'tts', 'dj', 'review'];
// A station run by SUB/WAVE Cloud (status.hosted): its box agent manages the
// LLM route and the voice engine, so those steps would only offer choices the
// controller then ignores (setup/hosted.ts).
export const HOSTED_STEP_ORDER: StepId[] = ['navidrome', 'dj', 'review'];

export const STEP_LABELS: Record<StepId, string> = {
  navidrome: 'Music source',
  llm: 'LLM',
  tts: 'TTS',
  dj: 'DJ persona',
  review: 'Review',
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

export function useWizard(hosted = false) {
  const auth = useAdminAuth();
  const [data, setData] = useState<WizardData>(DEFAULT_DATA);
  const [stepIdx, setStepIdx] = useState(0);
  const llmTestGeneration = useRef(new AsyncResultGeneration());
  const llmDiscoveryGeneration = useRef(new AsyncResultGeneration());
  const providerDrafts = useRef<ProviderDrafts>({});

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
  const next = useCallback(() => setStepIdx(i => Math.min(i + 1, steps.length - 1)), [steps]);
  const back = useCallback(() => setStepIdx(i => Math.max(i - 1, 0)), []);
  const goto = useCallback((id: StepId) => {
    const i = steps.indexOf(id);
    if (i >= 0) setStepIdx(i);
  }, [steps]);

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
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; serverType?: string; serverVersion?: string; error?: string };
      const result = { ok: !!j.ok, msg: j.ok ? `${j.serverType || 'Subsonic'} v${j.serverVersion || ''}` : (j.error || `controller returned HTTP ${r.status}`) };
      patch({ navidromeTest: result });
      return result;
    } catch (err: unknown) {
      const result = { ok: false, msg: fetchErrorMsg(err) };
      patch({ navidromeTest: result });
      return result;
    }
  }, [auth, patch]);

  const testLlm = useCallback(async (values: WizardData['llm']) => {
    // 60s client cap sits just above the controller's 45s generateText abort,
    // so a slow/unreachable model surfaces the server's error rather than a
    // bare client timeout — and the button can never hang forever.
    const generation = llmTestGeneration.current.begin();
    try {
      const r = await auth.adminFetch('/onboarding/test-llm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(values),
        signal: AbortSignal.timeout(60000),
      });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; sample?: string; error?: string };
      const result = { ok: !!j.ok, msg: j.ok ? `responded: "${j.sample}"` : (j.error || `controller returned HTTP ${r.status}`) };
      if (llmTestGeneration.current.isCurrent(generation)) patch({ llmTest: result });
      return result;
    } catch (err: unknown) {
      const result = { ok: false, msg: fetchErrorMsg(err) };
      if (llmTestGeneration.current.isCurrent(generation)) patch({ llmTest: result });
      return result;
    }
  }, [auth, patch]);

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
