'use client';

// Split feed, audio, and actions contexts by update cadence. Ref-backed actions stay stable; the
// shell owns the audio element.

import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefCallback,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import { onAirTrack, useStationFeed } from '@/hooks/useStationFeed';
import { usePlayer, type PlayerStatus } from '@/hooks/usePlayer';
import { useSignal, type Signal } from '@/hooks/useSignal';
import { useMediaSession } from '@/hooks/useMediaSession';
import { useClockZone } from '@/hooks/useClockZone';
import { displayTimezone } from '@/lib/clockZone';
import { FeedContext, useOptionalPlayerFeed, type PlayerFeed } from './feedContext';
import { useStationClient, type LikeResult, type LikeStatus } from '@/lib/stationClient';
import { listenerLeadMsForFormat, streamEnablementFor, type AudioFormat, type FormatAvailability } from '@/lib/audioFormat';
import { listenerRequestSchema } from '@/lib/schemas.generated';
import type { RequestResult } from '@/lib/types';

export interface PlayerAudio {
  audioRef: RefObject<HTMLAudioElement | null>;
  audioElementRef: RefCallback<HTMLAudioElement>;
  tunedIn: boolean;
  status: PlayerStatus;
  volume: number;
  muted: boolean;
  idleStopped: boolean;
  format: AudioFormat;
  availability: FormatAvailability;
  formatFailure: AudioFormat | null;
  /** Stream confirmed offline. useStationFeed's streamOnline is null until
   *  the first poll and only flips false after the confirm window, so this
   *  never flashes true on load. */
  offline: boolean;
  signal: Signal;
}

export interface PlayerActions {
  tune: () => void;
  play: () => void;
  pause: () => void;
  stop: () => void;
  /** The station gate took this listener off the air and holds them for the right password
   *  (lib/gateResume.ts). Written only by the gate; `pause` and `stop` drop it, because any other
   *  tune-out does. Here rather than in the gate so a Media Session command under the prompt reaches
   *  it, and so it dies with this provider on a showcase switch. */
  gateHoldRef: RefObject<boolean>;
  toggleMute: () => void;
  selectFormat: (format: AudioFormat) => void;
  setVolume: Dispatch<SetStateAction<number>>;
  /** Submit a listener request. Rejects on network error. */
  submitRequest: (text: string, name: string) => Promise<RequestResult>;
  /** Poll a submitted request's outcome (null on network error, so drawers
   *  keep trying). */
  pollRequest: (requestId: string) => Promise<RequestResult | null>;
  /** Like the track the listener hears (#991). null on network error; error
   *  statuses come back as a LikeResult with `error`. */
  likeCurrent: (songId: string) => Promise<LikeResult | null>;
  /** Liked-state + count for that airing. null on network error. */
  likeStatus: (songId: string) => Promise<LikeStatus | null>;
}

export type { PlayerFeed };
const AudioContext = createContext<PlayerAudio | null>(null);
const ActionsContext = createContext<PlayerActions | null>(null);

function useRequired<T>(ctx: React.Context<T | null>, name: string): T {
  const value = useContext(ctx);
  if (value == null) throw new Error(`${name} must be used inside <PlayerCoreProvider>`);
  return value;
}

export function usePlayerFeed(): PlayerFeed {
  return useRequired(FeedContext, 'usePlayerFeed');
}

export { useOptionalPlayerFeed };

export function usePlayerAudio(): PlayerAudio {
  return useRequired(AudioContext, 'usePlayerAudio');
}

export function usePlayerActions(): PlayerActions {
  return useRequired(ActionsContext, 'usePlayerActions');
}

export function PlayerCoreProvider({ children }: { children: ReactNode }) {
  const client = useStationClient();
  const [leadTrimMs, setLeadTrimMs] = useState(0);
  // Break the feed/player dependency cycle without duplicating format state:
  // the poll reads the latest player-owned selection.
  const activeFormatRef = useRef<AudioFormat>('mp3');
  const feed = useStationFeed({ activeFormat: activeFormatRef, leadTrimMs });
  const opusEnabled = feed.stream?.opusEnabled === true;
  const aacEnabled = feed.stream?.aacEnabled === true;
  const flacEnabled = feed.stream?.flacEnabled === true;
  // streamEnablementFor returns a plain object. Keep it stable across player-
  // owned state updates so usePlayer's preference hydration runs only when the
  // station actually changes an advertised mount.
  const streamEnablement = useMemo(
    () => streamEnablementFor({ opusEnabled, aacEnabled, flacEnabled }),
    [opusEnabled, aacEnabled, flacEnabled],
  );
  const {
    audioRef,
    audioElementRef,
    tunedIn,
    playbackState,
    status,
    volume,
    setVolume,
    tune,
    play,
    pause,
    stop,
    toggleMute,
    muted,
    idleStopped,
    format,
    availability,
    selectFormat,
    formatFailure,
  } = usePlayer({ streamEnablement, bufferSeconds: listenerLeadMsForFormat(feed.stream, 'mp3') / 1000, onLeadTrim: setLeadTrimMs });
  activeFormatRef.current = format;

  // Only an explicit false is offline — see PlayerAudio.offline.
  const offline = feed.streamOnline === false;
  const signal = useSignal({ tunedIn, status, offline });

  // usePlayer's tune/stop/toggleMute close over per-render state, so bridge
  // through refs and create the actions context value exactly once.
  const tuneRef = useRef(tune);
  const playRef = useRef(play);
  const pauseRef = useRef(pause);
  const stopRef = useRef(stop);
  const muteRef = useRef(toggleMute);
  const selectFormatRef = useRef(selectFormat);
  tuneRef.current = tune;
  playRef.current = play;
  pauseRef.current = pause;
  stopRef.current = stop;
  muteRef.current = toggleMute;
  selectFormatRef.current = selectFormat;
  const gateHoldRef = useRef(false);

  const actions = useMemo<PlayerActions>(
    () => ({
      tune: () => tuneRef.current(),
      play: () => playRef.current(),
      pause: () => {
        gateHoldRef.current = false;
        pauseRef.current();
      },
      stop: () => {
        gateHoldRef.current = false;
        stopRef.current();
      },
      gateHoldRef,
      toggleMute: () => muteRef.current(),
      selectFormat: next => selectFormatRef.current(next),
      setVolume,
      // Pre-flight against the shared request schema, the same rule the
      // controller's validateBody enforces, run once here for every skin. A
      // refusal comes back as an ordinary failed RequestResult and never touches
      // the network.
      submitRequest: (text, name) => {
        const parsed = listenerRequestSchema.safeParse({ text, name });
        if (!parsed.success) {
          return Promise.resolve({
            success: false,
            message: parsed.error.issues[0]?.message,
          });
        }
        return client.submitRequest(parsed.data.text, parsed.data.name);
      },
      pollRequest: requestId => client.requestStatus(requestId),
      likeCurrent: songId => client.likeCurrent(songId),
      likeStatus: songId => client.likeStatus(songId),
    }),
    [setVolume, client],
  );

  // Persona avatar for the OS lock screen while the DJ is talking. Prefer the
  // on-air show's persona; fall back to the global active one. The controller
  // emits a path without the `/api` prefix; client.resolve prepends the
  // station's API base.
  const avatarPath =
    (typeof feed.activeShow?.persona?.avatar === 'string' && feed.activeShow.persona.avatar) ||
    (typeof feed.dj?.avatar === 'string' ? feed.dj.avatar : '') ||
    '';
  const personaAvatarUrl = avatarPath ? client.resolve(avatarPath) : null;
  const personaName =
    (typeof feed.activeShow?.persona?.name === 'string' && feed.activeShow.persona.name) ||
    (typeof feed.dj?.name === 'string' ? feed.dj.name : '') ||
    null;

  const nowPlaying = useMemo(() => onAirTrack(feed.nowPlaying), [feed.nowPlaying]);

  // Wire OS-level media controls. No onSkip on the public listener: a stray
  // AirPods double-tap shouldn't skip the song for everyone.
  useMediaSession({
    playbackState,
    nowPlaying,
    onPlay: actions.play,
    onPause: actions.pause,
    onStop: actions.stop,
    boothFeed: feed.session.messages,
    leadMs: feed.leadMs,
    personaAvatarUrl,
    personaName,
  });

  // useStationFeed returns a fresh object every render; its fields are
  // reference-stable. Memoize on the fields so a volume drag doesn't cascade
  // into every feed consumer.
  const {
    context, dj, activeShow, listeners, streamOnline, stream,
    llmTokens, state, session, trackStartedAt, timezone, locale, leadMs, bufferMs,
  } = feed;
  const { zone: clockZone } = useClockZone();
  const shownTimezone = displayTimezone(timezone, clockZone);
  const feedValue = useMemo<PlayerFeed>(
    () => ({
      nowPlaying, context, dj, activeShow, listeners, streamOnline, stream,
      llmTokens, state, session, trackStartedAt, timezone: shownTimezone, locale, leadMs, bufferMs,
      stationTimezone: timezone, clockZone,
    }),
    [nowPlaying, context, dj, activeShow, listeners, streamOnline, stream,
     llmTokens, state, session, trackStartedAt, shownTimezone, locale, leadMs, bufferMs,
     timezone, clockZone],
  );

  const { latencyMs, quality } = signal;
  const audioValue = useMemo<PlayerAudio>(
    () => ({
      audioRef, audioElementRef, tunedIn, status, volume, muted, idleStopped, format,
      availability, formatFailure, offline,
      signal: { latencyMs, quality },
    }),
    [audioRef, audioElementRef, tunedIn, status, volume, muted, idleStopped, format,
     availability, formatFailure, offline, latencyMs, quality],
  );

  return (
    <FeedContext.Provider value={feedValue}>
      <AudioContext.Provider value={audioValue}>
        <ActionsContext.Provider value={actions}>{children}</ActionsContext.Provider>
      </AudioContext.Provider>
    </FeedContext.Provider>
  );
}
