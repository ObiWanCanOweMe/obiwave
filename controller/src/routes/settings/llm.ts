// Provider probing and model discovery. All read-only against the provider:
// nothing here writes settings. Part of the settings/ route split.

import express from 'express';
import * as settings from '../../settings.js';
import * as llmProvider from '../../llm/provider.js';
import { probeEmbeddingConfig } from '../../music/embeddings.js';
import { requireAdmin } from '../../middleware/auth.js';
import { SECRET_ENV_KEYS, secretValueIssue } from '../../setup/secrets.js';
import { OPENAI_COMPATIBLE_GATEWAYS } from '../../schemas/providers.js';
import { searchProviderEntry } from '../../schemas/settings.js';
import { applyCustomHeadersPatch } from '../../settings/vocab.js';
import type { EmbeddingCfg } from '../../llm/provider.js';
import { listenbrainzApiBase } from '../../broadcast/scrobble.js';
import { buildOutcrawlRequest, buildSpecStreamRequest, isFirecrawlKey, isKeenableKey } from '../../skills/web-search.js';
import { searchKeyMismatch } from '../../skills/search-key-policy.js';
import { generateText } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { fetchWithTimeout } from '../../util/fetch-timeout.js';
import { effectiveLiteLlmApiKey, effectiveLiteLlmBaseUrl } from '../../litellm-config.js';
import { kagiSearch } from '../../skills/web-search.js';
import {
  discoverModels,
  type ChatLeg,
  type ModelOwner,
} from './model-discovery.js';
import { probeFishKey } from '../../llm/speech.js';
import { checkDjBrain } from '../../llm/dj-brain.js';
import { lastfmKeyRefusal, lastfmKeyTestMessage } from '../../music/lastfm-tag-policy.js';
import { forgetLastfmRefusal } from '../../music/lastfm.js';
import { resolveLastfmApiKey } from '../../music/lastfm-shared.js';
import { unreachableLlmHint } from '../../setup/llm-reach-policy.js';

// Mounted onto the parent settings router in ../settings.ts.
export const router = express.Router();

// Distill a raw provider/SDK error into a one-line actionable message. With a
// `target` (a self-hosted server: Ollama, locca, openai-compatible), a
// connection that never opened is explained by its cause
// (setup/llm-reach-policy.ts) rather than as undici's bare "fetch failed".
function briefLlmError(err: unknown, secrets: string[] = [], target?: { url: string; name: string }): string {
  const hint = target ? unreachableLlmHint(err, target.url, target.name) : null;
  const e = err as { message?: string; toString(): string } | null | undefined;
  // Redact before truncating or splitting sentences: either can otherwise
  // leave a recognizable prefix of an echoed credential in the response.
  let raw = hint || e?.message || e?.toString() || '';
  for (const secret of [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)) {
    raw = raw.split(secret).join('[redacted]');
  }
  if (hint) return raw;
  const msg = raw.toLowerCase();
  if (msg.includes('401') || msg.includes('unauthorized') || msg.includes('invalid') && msg.includes('key') || msg.includes('incorrect api key')) {
    return 'Key rejected — check it\'s correct and hasn\'t expired';
  }
  if (msg.includes('403') || msg.includes('forbidden')) {
    return 'Access denied — your key may not have permission for this model';
  }
  if (msg.includes('429') || msg.includes('rate limit') || msg.includes('quota')) {
    return 'Rate limited or quota exceeded — try again shortly';
  }
  if (msg.includes('model') && (msg.includes('not found') || msg.includes('does not exist'))) {
    return 'Model not found — switch to a supported model in LLM settings';
  }
  if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('aborted')) {
    return 'Timed out — provider may be slow or unreachable';
  }
  const sentence = raw.split(/[.\n]/)[0].trim();
  return sentence.slice(0, 80) || 'Request failed';
}

// Non-mutating probe of one secret; builds a one-off client and never writes
// process.env or secrets.env. `hint` disambiguates a key shared by several
// providers (SEARCH_API_KEY probes Tavily, Brave, Firecrawl, Outcrawl or SpecStream) before
// saving, so the stored provider can't be trusted mid-edit; it falls back to
// the saved provider, then Tavily. maxOutputTokens stays at 32: OpenAI's
// Responses API rejects anything below 16.
async function probeKey(
  key: (typeof SECRET_ENV_KEYS)[number],
  value: string,
  hint?: string,
): Promise<{ ok: boolean; message: string }> {
  const cfg = settings.get().llm || {};
  const activeModel = (provider: string) =>
    cfg.provider === provider ? (cfg.model || '') : '';

  switch (key) {
    case 'ANTHROPIC_API_KEY': {
      try {
        const model = activeModel('anthropic') || 'claude-haiku-4-5-20251001';
        const m = createAnthropic({ apiKey: value })(model);
        await generateText({ model: m, prompt: 'Reply with the single word OK.', maxOutputTokens: 32, abortSignal: AbortSignal.timeout(15000) });
        return { ok: true, message: `✓ Anthropic key valid · model responded` };
      } catch (err) { return { ok: false, message: briefLlmError(err) }; }
    }
    case 'OPENAI_API_KEY': {
      try {
        const model = activeModel('openai') || 'gpt-4o-mini';
        const m = createOpenAI({ apiKey: value })(model);
        await generateText({ model: m, prompt: 'Reply with the single word OK.', maxOutputTokens: 32, abortSignal: AbortSignal.timeout(15000) });
        return { ok: true, message: `✓ OpenAI key valid · model responded` };
      } catch (err) { return { ok: false, message: briefLlmError(err) }; }
    }
    case 'GOOGLE_GENERATIVE_AI_API_KEY': {
      try {
        const model = activeModel('google') || 'gemini-1.5-flash';
        const m = createGoogleGenerativeAI({ apiKey: value })(model);
        await generateText({ model: m, prompt: 'Reply with the single word OK.', maxOutputTokens: 32, abortSignal: AbortSignal.timeout(15000) });
        return { ok: true, message: `✓ Google key valid · model responded` };
      } catch (err) { return { ok: false, message: briefLlmError(err) }; }
    }
    case 'DEEPSEEK_API_KEY': {
      try {
        const model = activeModel('deepseek') || 'deepseek-chat';
        const m = createDeepSeek({ apiKey: value })(model);
        await generateText({ model: m, prompt: 'Reply with the single word OK.', maxOutputTokens: 32, abortSignal: AbortSignal.timeout(15000) });
        return { ok: true, message: `✓ DeepSeek key valid · model responded` };
      } catch (err) { return { ok: false, message: briefLlmError(err) }; }
    }
    case 'OPENROUTER_API_KEY': {
      try {
        const model = activeModel('openrouter') || 'openai/gpt-4o-mini';
        const m = createOpenRouter({ apiKey: value, headers: llmProvider.OPENROUTER_APP_HEADERS })(model);
        await generateText({ model: m, prompt: 'Reply with the single word OK.', maxOutputTokens: 32, abortSignal: AbortSignal.timeout(15000) });
        return { ok: true, message: `✓ OpenRouter key valid · model responded` };
      } catch (err) { return { ok: false, message: briefLlmError(err) }; }
    }
    case 'AI_GATEWAY_API_KEY': {
      return { ok: true, message: 'Key format looks valid — confirm via a live LLM call' };
    }
    case 'FISH_API_KEY': {
      try {
        await probeFishKey(value);
        return { ok: true, message: '✓ Fish Audio key valid' };
      } catch (err) {
        return { ok: false, message: briefLlmError(err) };
      }
    }
    case 'ELEVENLABS_API_KEY': {
      const r = await fetch('https://api.elevenlabs.io/v1/user', {
        headers: { 'xi-api-key': value },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({})) as { detail?: { message?: string } | string };
        const msg = typeof j?.detail === 'string' ? j.detail : j?.detail?.message || '';
        return { ok: false, message: r.status === 401 ? 'Key rejected — check it\'s correct and active' : (msg || `Request failed (${r.status})`) };
      }
      const u = await r.json() as { first_name?: string };
      return { ok: true, message: `✓ ElevenLabs key valid${u.first_name ? ` · account: ${u.first_name}` : ''}` };
    }
    case 'KEENABLE_API_KEY':
    case 'SEARCH_API_KEY': {
      const provider = key === 'KEENABLE_API_KEY' ? 'keenable' : hint || settings.get().search?.provider || 'tavily';
      // Brave and Tavily searches refuse a key carrying another provider's
      // prefix, so the probe refuses it too, before any request: a Firecrawl key
      // pasted under Tavily must not reach Tavily (search-key-policy.ts).
      const refused = (target: string) => {
        const mismatch = searchKeyMismatch(target, value);
        return mismatch ? { ok: false, message: mismatch.charAt(0).toUpperCase() + mismatch.slice(1) } : null;
      };
      if (provider === 'brave') {
        const refusal = refused('brave');
        if (refusal) return refusal;
        const url = new URL('https://api.search.brave.com/res/v1/web/search');
        url.searchParams.set('q', 'test');
        url.searchParams.set('count', '1');
        const r = await fetch(url, {
          headers: { Accept: 'application/json', 'X-Subscription-Token': value },
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) {
          // Brave signals a bad token as 422 SUBSCRIPTION_TOKEN_INVALID, not
          // 401/403, so the error code has to be checked too.
          const j = await r.json().catch(() => ({})) as { error?: { code?: string } };
          const rejected = r.status === 401 || r.status === 403
            || j?.error?.code === 'SUBSCRIPTION_TOKEN_INVALID';
          return { ok: false, message: rejected ? 'Key rejected — check it\'s correct and active' : `Request failed (${r.status})` };
        }
        return { ok: true, message: '✓ Brave Search key valid' };
      }
      if (provider === 'keenable') {
        // keenableSearch sends only a keen_ value and runs keyless otherwise,
        // so any other key is not a rejected key, just one that goes unused.
        if (!isKeenableKey(value)) {
          return { ok: false, message: 'Not a Keenable key (they start with keen_) — searches run keyless without one' };
        }
        const r = await fetch('https://api.keenable.ai/v1/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': value, 'X-Keenable-Title': 'subwave' },
          body: JSON.stringify({ query: 'test', max_results: 1 }),
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) {
          return { ok: false, message: r.status === 401 || r.status === 403 ? 'Key rejected — check it\'s correct and active' : `Request failed (${r.status})` };
        }
        return { ok: true, message: '✓ Keenable key valid' };
      }
      if (provider === 'firecrawl') {
        // firecrawlSearch refuses anything but an fc- key, so another provider's
        // key is not sent here either.
        if (!isFirecrawlKey(value)) {
          return { ok: false, message: 'Not a Firecrawl key (they start with fc-)' };
        }
        // credit-usage rather than a search, which would spend credits on every
        // click. It answers a bad key with a 401 all the same.
        const r = await fetch('https://api.firecrawl.dev/v2/team/credit-usage', {
          headers: { Authorization: `Bearer ${value}` },
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) {
          return { ok: false, message: r.status === 401 || r.status === 403 ? 'Key rejected — check it\'s correct and active' : `Request failed (${r.status})` };
        }
        // A 200 proves the key, not its balance, so the count goes in the message
        // and a drained key doesn't read as valid. A body without a count stays a
        // plain pass: the key itself was accepted.
        const j = await r.json().catch(() => ({})) as { data?: { remainingCredits?: unknown } };
        const left = j?.data?.remainingCredits;
        if (typeof left !== 'number' || !Number.isFinite(left)) {
          return { ok: true, message: '✓ Firecrawl key valid' };
        }
        if (left <= 0) return { ok: false, message: 'Firecrawl key valid, but it has no credits left' };
        return { ok: true, message: `✓ Firecrawl key valid · ${left} credit${left === 1 ? '' : 's'} left` };
      }
      if (provider === 'outcrawl') {
        // Outcrawl searches refuse anything but an ock_ key, so the probe does too.
        const refusal = refused('outcrawl');
        if (refusal) return refusal;
        // A one-result search, the cheapest call that proves the key.
        const { url, init } = buildOutcrawlRequest({ query: 'test', apiKey: value, limit: 1 });
        const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
        if (!r.ok) {
          // Outcrawl's error body is { code, message, details }, and its docs map
          // no HTTP status to a code, so a documented code decides first.
          // `quota_exceeded` is a plan ceiling, either requests per minute or
          // monthly credits, so the message names both. A body without a code
          // falls back to the status.
          const j = await r.json().catch(() => ({})) as { code?: unknown };
          const code = typeof j?.code === 'string' ? j.code : '';
          if (code === 'unauthorized' || r.status === 401 || r.status === 403) {
            return { ok: false, message: 'Key rejected — check it\'s correct and active' };
          }
          if (code === 'quota_exceeded') {
            return { ok: false, message: 'Outcrawl key valid, but the account is over its plan limit (monthly credits or requests per minute)' };
          }
          if (r.status === 402) return { ok: false, message: 'Outcrawl key valid, but it has no credits left' };
          return { ok: false, message: `Request failed (${r.status})` };
        }
        return { ok: true, message: '✓ Outcrawl key valid' };
      }
      if (provider === 'specstream') {
        // SpecStream searches refuse anything but an ss_ key, so the probe does too.
        const refusal = refused('specstream');
        if (refusal) return refusal;
        // A one-result search, the cheapest call that proves the key.
        const { url, init } = buildSpecStreamRequest({ query: 'test', apiKey: value, limit: 1 });
        const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
        if (!r.ok) {
          // SpecStream's public docs give no error body to read and no meaning
          // for a keyed 401/403; a 402 is documented only for a keyless call and
          // for a per-end-user cap this probe never sets. So the status alone
          // decides, and neither 402 nor 403 calls the key valid: each names
          // only what the status proves, a refused payment or a refused key.
          if (r.status === 401) return { ok: false, message: 'Key rejected — check it\'s correct and active' };
          if (r.status === 402) return { ok: false, message: 'SpecStream would not charge for the search (402) — check the account\'s balance and spending limits' };
          if (r.status === 403) return { ok: false, message: 'SpecStream refused this key (403) — check it\'s active and allowed to spend' };
          return { ok: false, message: `Request failed (${r.status})` };
        }
        return { ok: true, message: '✓ SpecStream key valid' };
      }
      const refusal = refused('tavily');
      if (refusal) return refusal;
      const r = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${value}` },
        body: JSON.stringify({ query: 'test', max_results: 1 }),
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) {
        return { ok: false, message: r.status === 401 || r.status === 403 ? 'Key rejected — check it\'s correct and active' : `Request failed (${r.status})` };
      }
      return { ok: true, message: '✓ Tavily key valid' };
    }
    case 'KAGI_API_KEY': {
      try {
        await kagiSearch('SUB-WAVE radio diagnostic ping', undefined, { apiKey: value });
        return { ok: true, message: '✓ Kagi Search key valid' };
      } catch (error) {
        const message = String((error as Error)?.message || '');
        if (/\b(?:401|403)\b/.test(message)) {
          return { ok: false, message: 'Kagi key is invalid or lacks Search API access' };
        }
        if (/\b429\b/.test(message)) {
          return { ok: false, message: 'Kagi rate limit, quota, or API balance prevented the request' };
        }
        if (/timeout|timed out|aborted|fetch failed|ENOTFOUND|ECONNREFUSED/i.test(message)) {
          return { ok: false, message: 'Kagi could not be reached' };
        }
        if (/unsupported response/i.test(message)) {
          return { ok: false, message: 'Kagi returned an unsupported response' };
        }
        const safeMessage = message.replaceAll(value, '[redacted]');
        return { ok: false, message: safeMessage.slice(0, 80) || 'Kagi Search request failed' };
      }
    }
    case 'EMBEDDING_API_KEY': {
      const embCfg = settings.get().embedding || {};
      const r = await probeEmbeddingConfig({
        provider: embCfg.provider || undefined,
        model: embCfg.model || undefined,
        baseUrl: embCfg.baseUrl || undefined,
        ollamaUrl: embCfg.ollamaUrl || undefined,
        apiKey: value,
      });
      return {
        ok: r.code === 'ok',
        message: r.code === 'ok'
          ? `✓ Embeddings working${r.dim ? ` (${r.dim}-dim)` : ''}`
          : r.message,
      };
    }
    case 'LASTFM_API_KEY': {
      const url = `https://ws.audioscrobbler.com/2.0/?method=artist.getinfo&artist=Radiohead&api_key=${encodeURIComponent(value)}&format=json`;
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const j = await r.json().catch(() => null) as { error?: number; message?: string } | null;
      if (!r.ok || j?.error) {
        // A refused key reads as the tagging run reads it (lastfm-tag-policy.ts):
        // a valid key without Pro answers 33 here, and still scrobbles.
        const refusal = lastfmKeyRefusal(j);
        return { ok: false, message: refusal ? lastfmKeyTestMessage(refusal) : (j?.message || `Request failed (${r.status})`) };
      }
      // The configured key reading now is asked again by the next tagging run,
      // even if Last.fm refused it earlier in the process (lastfm.ts). Another
      // value passing says nothing about the key the runs send.
      if (value === resolveLastfmApiKey().trim()) forgetLastfmRefusal();
      return { ok: true, message: '✓ Last.fm API key valid' };
    }
    case 'LISTENBRAINZ_USER_TOKEN': {
      const r = await fetch(`${listenbrainzApiBase()}/validate-token`, {
        headers: { Authorization: `Token ${value}` },
        signal: AbortSignal.timeout(8000),
      });
      const j = await r.json().catch(() => ({})) as { valid?: boolean; user_name?: string; message?: string };
      if (!j.valid) {
        return { ok: false, message: 'Token not valid — check your ListenBrainz user token' };
      }
      return { ok: true, message: `✓ ListenBrainz token valid${j.user_name ? ` · user: ${j.user_name}` : ''}` };
    }
    case 'DISCOGS_TOKEN': {
      const r = await fetch('https://api.discogs.com/oauth/identity', {
        headers: { Authorization: `Discogs token=${value}`, 'User-Agent': 'subwave/1.0 +https://github.com/perminder-klair/subwave' },
        signal: AbortSignal.timeout(8000),
      });
      // 401 or 403 is the token refused, as the year lookup reads it (music/discogs.ts).
      if (!r.ok) {
        return { ok: false, message: r.status === 401 || r.status === 403 ? 'Token rejected — check your Discogs personal access token' : `Request failed (${r.status})` };
      }
      const j = await r.json().catch(() => ({})) as { username?: string };
      return { ok: true, message: `✓ Discogs token valid${j.username ? ` · user: ${j.username}` : ''}` };
    }
    default: {
      // A fixed-endpoint gateway's model list, with the key as a Bearer; no
      // model is called, as in the CLI's probeGatewayModels. Requesty's list is
      // public, but a bearer it can't verify is a 403 ("Invalid authorization
      // token"), so 401 and 403 both read as a rejected key.
      const gw = OPENAI_COMPATIBLE_GATEWAYS.find(g => g.envVar === key);
      if (!gw) return { ok: false, message: `No probe defined for ${key}` };
      const r = await fetch(`${gw.openaiCompatible.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${value}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) {
        return { ok: false, message: r.status === 401 || r.status === 403 ? 'Key rejected — check it\'s correct and active' : `Request failed (${r.status})` };
      }
      return { ok: true, message: `✓ ${gw.label} key valid` };
    }
  }
}

// ---------------------------------------------------------------------------
// POST /settings/secrets/test — probe a key against its provider WITHOUT
// saving. Body: { key: string, value: string, provider?: string } — provider
// scopes every search probe to its credential owner. Always 200s with { ok,
// message, latencyMs } — a bad key is a normal, actionable answer.
// ---------------------------------------------------------------------------
router.post('/settings/secrets/test', requireAdmin, async (req, res) => {
  const { key, value, provider } = req.body || {};
  if (!key || typeof key !== 'string') {
    return res.status(400).json({ ok: false, message: 'key is required', latencyMs: 0 });
  }
  if (!(SECRET_ENV_KEYS as readonly string[]).includes(key)) {
    return res.status(400).json({ ok: false, message: `Unknown key: ${key}`, latencyMs: 0 });
  }
  const requestedProvider = typeof provider === 'string' ? provider : '';
  let searchProvider: string | undefined;
  if (key === 'SEARCH_API_KEY') {
    const savedProvider = settings.get().search?.provider || '';
    const usesSharedKey = (id: string | undefined) => !!id && searchProviderEntry(id)?.envVar === key;
    searchProvider = requestedProvider || (usesSharedKey(savedProvider) ? savedProvider : 'tavily');
    if (!usesSharedKey(searchProvider)) {
      return res.status(400).json({ ok: false, message: `${key} does not match provider ${searchProvider}`, latencyMs: 0 });
    }
  } else if (key === 'KEENABLE_API_KEY') {
    searchProvider = requestedProvider || 'keenable';
    if (searchProvider !== 'keenable') return res.status(400).json({ ok: false, message: `${key} does not match provider ${searchProvider}`, latencyMs: 0 });
  } else if (key === 'KAGI_API_KEY') {
    searchProvider = requestedProvider || 'kagi';
    if (searchProvider !== 'kagi') {
      return res.status(400).json({ ok: false, message: `${key} does not match provider ${searchProvider}`, latencyMs: 0 });
    }
  }
  let targetValue = typeof value === 'string' ? value.trim() : '';
  if (!targetValue) {
    const isSearchProbe = key === 'SEARCH_API_KEY' || key === 'KAGI_API_KEY' || key === 'KEENABLE_API_KEY';
    if (isSearchProbe && searchProvider) {
      targetValue = settings.searchKeyFor(searchProvider);
    }
    // If no provider-owned value was found, check whether this key is set in
    // the environment. This preserves all existing non-search probes.
    if (!targetValue) targetValue = (process.env[key] || '').trim();
    if (!targetValue) {
      return res.status(400).json({ ok: false, message: 'value is required when key is not set in environment', latencyMs: 0 });
    }
  }
  const issue = secretValueIssue(targetValue);
  if (issue) return res.json({ ok: false, message: issue, latencyMs: 0 });
  const t0 = Date.now();
  try {
    const result = await probeKey(
      key as (typeof SECRET_ENV_KEYS)[number],
      targetValue,
      searchProvider || requestedProvider || undefined,
    );
    res.json({ ok: result.ok, message: result.message, latencyMs: Date.now() - t0 });
  } catch (err: unknown) {
    res.json({ ok: false, message: (err as { message?: string })?.message || 'probe failed', latencyMs: Date.now() - t0 });
  }
});

// ---------------------------------------------------------------------------
// POST /settings/llm/discover — probe a locca / openai-compatible server for
// liveness + its loaded model list, so the onboarding wizard and admin
// Settings UI can auto-fill the model field with no hand-typing. Non-mutating.
// `?baseUrl=` overrides; default is the locca host URL (host.docker.internal:8080).
// Always 200s with { reachable, models, baseUrl } — an unreachable server is a
// normal answer, not an error.
// ---------------------------------------------------------------------------
router.post('/settings/llm/discover', requireAdmin, async (req, res) => {
  const baseUrl =
    String(req.body?.baseUrl || '').trim().replace(/\/+$/, '') ||
    llmProvider.DEFAULT_LOCCA_BASE_URL;
  try {
    const r = await fetchWithTimeout(`${baseUrl}/models`, { timeoutMs: 3000, bodyDeadline: true });
    if (!r.ok) {
      return res.json({ reachable: false, models: [], baseUrl, error: `HTTP ${r.status}` });
    }
    const data = (await r.json()) as { data?: unknown };
    const models = Array.isArray(data?.data)
      ? (data.data as { id?: unknown }[]).map((m) => m?.id).filter((id): id is string => typeof id === 'string')
      : [];
    res.json({ reachable: true, models, baseUrl });
  } catch (err: unknown) {
    res.json({ reachable: false, models: [], baseUrl, error: (err as { message?: string })?.message || 'unreachable' });
  }
});

router.get('/settings/llm/discover', requireAdmin, (_req, res) => {
  res.status(405).json({
    reachable: false,
    models: [],
    baseUrl: '',
    error: 'Direct model discovery requires POST',
  });
});

type LlmLegIdentity = 'primary' | 'fallback' | 'onboarding';

function normalizedProviderEndpoint(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

function savedProviderEndpoints(provider: string): Set<string> {
  const state = settings.get();
  const endpoints = new Set<string>();
  for (const leg of [state.llm, state.llm?.fallback]) {
    const mapped = normalizedProviderEndpoint(leg?.providerBaseUrls?.[provider]);
    if (mapped) endpoints.add(mapped);
    if (leg?.provider === provider) {
      const active = normalizedProviderEndpoint(leg.baseUrl);
      if (active) endpoints.add(active);
    }
  }
  // Locca's blank saved URL resolves to this fixed built-in endpoint.
  if (provider === 'locca') endpoints.add(llmProvider.DEFAULT_LOCCA_BASE_URL);
  return endpoints;
}

function llmLegIdentity(value: unknown): LlmLegIdentity {
  const leg = String(value || 'primary');
  if (leg === 'primary' || leg === 'fallback' || leg === 'onboarding') return leg;
  throw new Error('leg must be primary, fallback, or onboarding');
}

async function resolveLiteLlmRouteConfig(input: {
  leg: LlmLegIdentity;
  baseUrl?: unknown;
  apiKey?: unknown;
}) {
  await settings.load();
  const s = settings.get();
  const savedLeg = input.leg === 'primary'
    ? s.llm
    : input.leg === 'fallback'
      ? s.llm?.fallback
      : undefined;
  const savedIsLiteLlm = savedLeg?.provider === 'litellm';
  const suppliedBaseUrl = normalizedProviderEndpoint(input.baseUrl);
  const suppliedApiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  const savedBaseUrl = normalizedProviderEndpoint(
    savedLeg?.providerBaseUrls?.litellm || (savedIsLiteLlm ? savedLeg?.baseUrl : ''),
  );
  const environmentBaseUrl = effectiveLiteLlmBaseUrl({});
  const baseUrl = suppliedBaseUrl || savedBaseUrl || environmentBaseUrl;
  let apiKey = suppliedApiKey;
  if (!apiKey && savedProviderEndpoints('litellm').has(baseUrl)) {
    apiKey = effectiveLiteLlmApiKey({
      apiKey: settings.llmKeyFor('litellm'),
    });
  }
  if (!apiKey && baseUrl === environmentBaseUrl) {
    apiKey = effectiveLiteLlmApiKey({});
  }
  return {
    baseUrl,
    apiKey,
  };
}

// Owner-aware model discovery. POST keeps unsaved URLs/tokens out of browser,
// proxy, and server query logs. The owner selects runtime credential precedence
// and the chat leg selects the primary/fallback credential boundary.
router.post('/settings/llm/models', requireAdmin, async (req, res) => {
  const owner = String(req.body?.owner || '').trim() as ModelOwner;
  const provider = String(req.body?.provider || '').trim();
  if (!['chat', 'embedding', 'tts'].includes(owner)) {
    return res.status(400).json({ ok: false, models: [], provider, error: 'owner must be chat, embedding, or tts' });
  }
  if (!provider) {
    return res.status(400).json({ ok: false, models: [], provider, error: 'provider is required' });
  }
  let leg: ChatLeg | undefined;
  if (owner === 'chat') {
    try {
      leg = llmLegIdentity(req.body?.leg);
    } catch (error) {
      return res.status(400).json({
        ok: false,
        models: [],
        provider,
        error: (error as Error).message,
      });
    }
  }
  try {
    const result = await discoverModels({
      owner,
      provider,
      leg,
      baseUrl: typeof req.body?.baseUrl === 'string' ? req.body.baseUrl : '',
      ollamaUrl: typeof req.body?.ollamaUrl === 'string' ? req.body.ollamaUrl : '',
      apiKey: typeof req.body?.apiKey === 'string' ? req.body.apiKey : '',
      headers: req.body?.headers,
    });
    res.json({ ok: true, ...result });
  } catch (err: unknown) {
    res.json({
      ok: false,
      models: [],
      provider,
      error: (err as { message?: string })?.message || 'discovery failed',
    });
  }
});

// ---------------------------------------------------------------------------
// POST /settings/llm/probe-compat — live probe for an openai-compatible key.
// Body: { apiKey: string, baseUrl: string, model: string }
// Always 200s with { ok, message, latencyMs }. The key is NOT saved.
// ---------------------------------------------------------------------------
// 'set' is getRedacted()'s sentinel and means "the value already on file", read
// here exactly as applyLlmLegPatch reads it on the save path. Never throws.
function hasRedactedHeader(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return Object.values(raw as Record<string, unknown>).some((v) => v === 'set');
}

function resolveProbeHeaders(raw: unknown, stored: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const onFile = (stored && typeof stored === 'object' ? stored : {}) as Record<string, unknown>;
  for (const name of Object.keys(raw as Record<string, unknown>)) {
    const v = (raw as Record<string, unknown>)[name];
    const resolved = v === 'set' ? onFile[name.trim()] : v;
    if (typeof resolved === 'string' && resolved.trim()) out[name.trim()] = resolved.trim();
  }
  return out;
}

router.post('/settings/llm/probe-compat', requireAdmin, async (req, res) => {
  const { apiKey, baseUrl, model, provider, headers } = req.body || {};
  const submittedProvider = typeof provider === 'string' ? provider.trim() : '';
  const hasSubmittedLeg = Object.prototype.hasOwnProperty.call(req.body || {}, 'leg');
  const compatibleProviders = new Set(['openai-compatible', 'locca', 'litellm']);
  if (submittedProvider && !compatibleProviders.has(submittedProvider)) {
    return res.status(400).json({ ok: false, message: 'provider must be openai-compatible, locca, or litellm', latencyMs: 0 });
  }
  if (!submittedProvider && hasSubmittedLeg) {
    return res.status(400).json({ ok: false, message: 'provider is required when leg is supplied', latencyMs: 0 });
  }
  const isLiteLlm = submittedProvider === 'litellm';
  if (!isLiteLlm && (!baseUrl || typeof baseUrl !== 'string' || !baseUrl.trim())) {
    return res.status(400).json({ ok: false, message: 'baseUrl is required', latencyMs: 0 });
  }
  if (!model || typeof model !== 'string' || !model.trim()) {
    return res.status(400).json({ ok: false, message: 'model is required', latencyMs: 0 });
  }
  const t0 = Date.now();
  const probeSecrets: string[] = [];
  let resolvedBaseUrl = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  try {
    let resolvedApiKey = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (isLiteLlm) {
      const cfg = await resolveLiteLlmRouteConfig({
        leg: llmLegIdentity(req.body?.leg),
        baseUrl,
        apiKey,
      });
      resolvedBaseUrl = cfg.baseUrl;
      resolvedApiKey = cfg.apiKey;
      if (!resolvedBaseUrl) {
        return res.status(400).json({ ok: false, message: 'baseUrl is required', latencyMs: 0 });
      }
    } else if (!resolvedApiKey) {
      await settings.load();
      if (submittedProvider) {
        // Provider-scoped keys may be reused across legs, but only at an exact
        // saved endpoint (or Locca's fixed built-in endpoint).
        resolvedApiKey = savedProviderEndpoints(submittedProvider).has(resolvedBaseUrl)
          ? settings.llmKeyFor(submittedProvider)
          : '';
      } else {
        // Backward compatibility for pre-provider/pre-leg clients only:
        // identify an exact saved leg by URL, then use that leg's provider key.
        const s = settings.get();
        const savedLeg = [s.llm, s.llm?.fallback].find((leg) =>
          !!resolvedBaseUrl
          && resolvedBaseUrl === normalizedProviderEndpoint(leg?.baseUrl));
        resolvedApiKey = savedLeg
          ? settings.llmKeyFor(savedLeg.provider || 'openai-compatible')
          : '';
      }
    }

    // Stored custom headers are credentials: resolve sentinels only for the
    // selected saved leg at its exact endpoint, never an arbitrary probe URL.
    let storedHeaders: unknown;
    if (hasRedactedHeader(headers)) {
      await settings.load();
      const state = settings.get();
      const identity = llmLegIdentity(req.body?.leg);
      const candidates = hasSubmittedLeg
        ? identity === 'onboarding' ? [] : [identity === 'fallback' ? state.llm?.fallback : state.llm]
        : [state.llm, state.llm?.fallback];
      storedHeaders = candidates.find(leg =>
        (!submittedProvider || leg?.provider === submittedProvider)
        && !!resolvedBaseUrl
        && normalizedProviderEndpoint(leg?.baseUrl) === resolvedBaseUrl)?.headers;
    }
    const probeHeaders = llmProvider.customHeaders({
      headers: resolveProbeHeaders(headers, storedHeaders),
    });

    probeSecrets.push(resolvedApiKey, ...Object.values(probeHeaders ?? {}));
    const m = createOpenAI({
      apiKey: resolvedApiKey || 'no-key',
      baseURL: resolvedBaseUrl,
      ...(probeHeaders ? { headers: probeHeaders } : {}),
    }).chat(model.trim());
    await generateText({
      model: m,
      prompt: 'Reply with the single word OK.',
      maxOutputTokens: 32,
      abortSignal: AbortSignal.timeout(15000),
    });
    res.json({ ok: true, message: '✓ Model responded', latencyMs: Date.now() - t0 });
  } catch (err: unknown) {
    res.json({ ok: false, message: briefLlmError(err, probeSecrets, { url: resolvedBaseUrl, name: submittedProvider === 'locca' ? 'locca' : 'the server' }), latencyMs: Date.now() - t0 });
  }
});

// What a DJ Brain key includes (brain only, or brain + studio voice), so the
// one-key setup wires the voice only for a plan that has one. A blank key reads
// the provider key only at a saved endpoint. Always 200s; never saves.
router.post('/settings/dj-brain/check', requireAdmin, async (req, res) => {
  const { apiKey, baseUrl } = req.body || {};
  if (!baseUrl || typeof baseUrl !== 'string' || !baseUrl.trim()) {
    return res.status(400).json({ ok: false, voice: false, message: 'baseUrl is required', latencyMs: 0 });
  }
  let key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    await settings.load();
    if (req.body?.leg !== 'onboarding'
      && savedProviderEndpoints('openai-compatible').has(normalizedProviderEndpoint(baseUrl))) {
      key = settings.llmKeyFor('openai-compatible');
    }
  }
  const keyIssue = key ? secretValueIssue(key) : null;
  if (keyIssue) return res.json({ ok: false, voice: false, message: keyIssue, latencyMs: 0 });
  const result = await checkDjBrain(baseUrl, key);
  if (!result.ok) result.message = briefLlmError({ message: result.message }, [key]);
  res.json(result);
});

// Discovery is POST-only: URL/key form values must never enter access logs.
router.get('/settings/llm/models', requireAdmin, (_req, res) => {
  res.status(405).json({
    ok: false,
    models: [],
    provider: '',
    error: 'Model discovery requires POST with an explicit credential owner',
  });
});

// Test whether the configured (or supplied) embedding endpoint can actually
// embed, before a long tagging run. Body overrides test unsaved form values;
// omitted fields fall back to settings.embedding then llm. POST rather than
// query params so the bearer token never rides a URL access logs capture.
// Always 200s with { ok, dim, code, message }.
router.post('/settings/embedding/probe', requireAdmin, async (req, res) => {
  const overrides: Partial<EmbeddingCfg> = {};
  for (const k of ['provider', 'model', 'baseUrl', 'ollamaUrl', 'apiKey'] as const) {
    const v = (req.body || {})[k];
    if (typeof v === 'string' && v.trim()) overrides[k] = v.trim();
  }
  const keyIssue = overrides.apiKey ? secretValueIssue(overrides.apiKey) : null;
  if (keyIssue) return res.json({ ok: false, dim: null, code: 'invalid', message: keyIssue });
  if ((req.body || {}).headers !== undefined) {
    try {
      const saved = llmProvider.resolveEmbeddingCfg(overrides).headers || {};
      // Sentinels may resolve only against the effective provider and endpoint.
      overrides.headers = applyCustomHeadersPatch(saved, req.body.headers, 'embedding');
    } catch (err: unknown) {
      return res.json({ ok: false, dim: null, code: 'invalid', message: (err as Error).message });
    }
  }
  try {
    const r = await probeEmbeddingConfig(overrides);
    let message = r.message;
    // Test-only: a not-yet-pulled Ollama model is auto-pulled on the next run.
    // Kept out of the shared actionableMessage, which the tagger reuses only
    // AFTER an auto-pull has already failed.
    if (r.code === 'not_found' && r.provider === 'ollama') {
      message += '\n  You can ignore this — the tagger pulls this model automatically when you start a run.';
    }
    res.json({ ok: r.code === 'ok', dim: r.dim ?? null, code: r.code, message });
  } catch (err: unknown) {
    res.json({ ok: false, dim: null, code: 'unknown', message: (err as { message?: string })?.message || 'probe failed' });
  }
});
