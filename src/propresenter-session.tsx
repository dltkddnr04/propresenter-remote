import React, { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBase, ProPresenterApiError, ProPresenterClient } from './propresenter-client';
import {
  CanonicalState, ConnectionSettings, LibraryPresentationContext, PlaylistItemContext, PresentationCueTarget, PresentationGroupIndex, ActivePresentationContext, PresentationContext, Slide,
  acceptCanonicalSnapshot, arrangementFingerprint, asArrangementCueIndex, cueContentKey, currentCueIndex, enrichPlaylistContext, flattenSlides, isActivePlaylistContext, isCurrentContext, normalizeCanonicalState, presentationIdOf,
  normalizeLibraries, normalizeLibraryItems, normalizePlaylistItems, normalizePlaylistTree,
} from './propresenter';

const POLLING_INTERVAL_MS = 400;
export type Connection = { status: 'connecting' | 'connected' | 'error'; error: string | null };
export type ActiveCueSnapshot = {
  slides: Slide[];
  presentationId: string | null;
  playlistId: string | null;
  playlistItemId: string | null;
  playlistItemIndex: number | null;
  arrangementName: string | null;
  playlistItemCacheKey: string | null;
  arrangementFingerprint: string;
  canonicalRevision: number | null;
  fetchGeneration: number;
  transitionGeneration: number;
  fetchedAt: number;
  /** True only after the payload has passed the active-context stability gate. */
  verified: boolean;
};
export type ActiveGroupTarget = { index: PresentationGroupIndex; groupKey: string; presentationId: string; playlistItemCacheKey: string | null; arrangementFingerprint: string; transitionGeneration: number; fetchedAt: number; verified: boolean };
export type PresentationCueData = { slides: Slide[]; snapshot: ActiveCueSnapshot | null };
export type ProPresenterCommands = {
  pending: boolean; error: string | null; blocked: boolean; next: () => Promise<void>; previous: () => Promise<void>;
  triggerPresentationCue: (context: ActivePresentationContext, target: PresentationCueTarget) => Promise<void>;
  triggerPlaylistCue: (context: PlaylistItemContext, target: PresentationCueTarget) => Promise<void>;
  triggerPlaylistItem: (context: PlaylistItemContext) => Promise<void>;
  triggerLibraryCue: (context: LibraryPresentationContext, target: PresentationCueTarget) => Promise<void>;
  triggerActiveGroup: (group: ActiveGroupTarget) => Promise<void>; clearError: () => void;
};
export type ProPresenterSession = { base: string; client: ProPresenterClient; state: CanonicalState | null; connection: Connection; commands: ProPresenterCommands; arrangementGeneration: number; arrangementVerifier: ArrangementTransitionVerifier };
const SessionContext = createContext<ProPresenterSession | null>(null);
const sessionKey = (base: string) => ['propresenter-session', base] as const;
const HEALTH_GRACE_MS = 5_000;
const PLAYLIST_TRANSITION_TIMEOUT_MS = 5_000;
const ACTIVE_ARRANGEMENT_TIMEOUT_MS = 5_000;
const ACTIVE_ARRANGEMENT_BASELINE_TIMEOUT_MS = 1_000;
const COMMAND_QUEUE_LIMIT = 8;
const COMMAND_QUEUE_MAX_AGE_MS = 3_000;
const COMMAND_STATE_MAX_AGE_MS = 1_500;
const COMMAND_TOTAL_DEADLINE_MS = 10_000;

export function connectionHealth(root: { isError: boolean; error: unknown }, state: CanonicalState | null, lastSuccessfulPollAt: number | null, now = Date.now(), diagnostic: unknown = null): Connection {
  if (!state && lastSuccessfulPollAt === null) {
    return root.isError ? { status: 'error', error: root.error instanceof Error ? root.error.message : 'ProPresenter에 연결할 수 없습니다.' } : { status: 'connecting', error: null };
  }
  const recentlyHealthy = lastSuccessfulPollAt !== null && now - lastSuccessfulPollAt < HEALTH_GRACE_MS;
  if (!recentlyHealthy && (root.isError || lastSuccessfulPollAt !== null)) return { status: 'error', error: root.error instanceof Error ? root.error.message : 'ProPresenter 상태 갱신이 중단되었습니다.' };
  if (state) return { status: 'connected', error: diagnostic instanceof Error ? diagnostic.message : null };
  return { status: 'connecting', error: null };
}

function samePosition(left: Awaited<ReturnType<ProPresenterClient['presentationPosition']>>, right: Awaited<ReturnType<ProPresenterClient['presentationPosition']>>): boolean {
  const a = left.presentation_index; const b = right.presentation_index;
  return a?.index === b?.index && a?.presentation_id?.uuid === b?.presentation_id?.uuid;
}

function sameActivePlaylist(left: Awaited<ReturnType<ProPresenterClient['activePlaylist']>>, right: Awaited<ReturnType<ProPresenterClient['activePlaylist']>>): boolean {
  const a = left.presentation;
  const b = right.presentation;
  return a?.playlist?.uuid === b?.playlist?.uuid
    && a?.item?.uuid === b?.item?.uuid
    && a?.item?.index === b?.item?.index;
}

function commandFailure(message: string, path: string): ProPresenterApiError {
  return new ProPresenterApiError(message, path, null, 'command');
}

function isTransientArrangementRead(error: unknown): boolean {
  if (!(error instanceof ProPresenterApiError)) return false;
  if (error.kind === 'network') return true;
  if (error.kind !== 'http') return false;
  return error.status === 408 || error.status === 425 || error.status === 429 || (error.status !== null && error.status >= 500);
}

function canonicalPlaylistItemMatches(state: CanonicalState | null | undefined, context: PlaylistItemContext): boolean {
  return Boolean(state
    && state.identityCoherent !== false
    && state.playlistId === context.playlistId
    && state.playlistItemId === context.playlistItemId
    && state.playlistItemIndex === context.playlistItemIndex
    && state.presentationId === context.presentationId);
}

function sameCanonicalOutputIdentity(left: CanonicalState, right: CanonicalState): boolean {
  return left.playlistId === right.playlistId
    && left.playlistItemId === right.playlistItemId
    && left.playlistItemIndex === right.playlistItemIndex
    && left.presentationId === right.presentationId;
}

function arrangementOutputKey(state: CanonicalState | null | undefined): string {
  if (!state) return 'no-output';
  return JSON.stringify([
    state.playlistId,
    state.playlistItemId,
    state.playlistItemIndex === null ? null : Number(state.playlistItemIndex),
    state.presentationId,
    state.arrangementName,
  ]);
}

function arrangementOutputBaseKey(state: CanonicalState | null | undefined): string {
  if (!state) return 'no-output';
  return JSON.stringify([
    state.playlistId,
    state.playlistItemId,
    state.playlistItemIndex === null ? null : Number(state.playlistItemIndex),
    state.presentationId,
  ]);
}

type VerifiedArrangement = { outputKey: string; presentationId: string; fingerprint: string; generation: number };
type ArrangementCandidate = { outputKey: string; presentationId: string; fingerprint: string; generation: number; count: number };
export type ArrangementVerification = { verified: boolean; count: number; transitionGeneration: number };

/**
 * Shared by Controller, Remote, and the command layer. Stability alone can
 * establish an initial snapshot, but after an observed output-context change
 * with the same presentation UUID, the new arrangement must differ from the
 * last verified arrangement and then remain stable. If both arrangements have
 * the same fingerprint, the runtime gives us no evidence to distinguish them.
 */
export class ArrangementTransitionVerifier {
  private outputKey: string | null = null;
  private outputBaseKey: string | null = null;
  private presentationId: string | null = null;
  private generation = 0;
  private lastVerified: VerifiedArrangement | null = null;
  private valid = false;
  private readonly history = new Map<string, VerifiedArrangement>();
  private previousFingerprint: string | null = null;
  private candidate: ArrangementCandidate | null = null;
  private blockedSameUuidBaseKey: string | null = null;
  private explicitUuidTransitionBaseKey: string | null = null;
  private explicitUuidTransitionGeneration: number | null = null;

  get currentGeneration(): number { return this.generation; }
  generationFor(state: CanonicalState | null): number {
    return state && state.identityCoherent !== false && arrangementOutputKey(state) !== this.outputKey ? this.generation + 1 : this.generation;
  }

  observe(state: CanonicalState | null): number {
    // `null` means canonical identity is currently unavailable, not that a
    // different output context was authoritatively observed. Preserve the last
    // known identity/evidence until a concrete snapshot arrives.
    if (!state || state.identityCoherent === false) return this.generation;
    const key = arrangementOutputKey(state);
    const baseKey = arrangementOutputBaseKey(state);
    const baseChanged = baseKey !== this.outputBaseKey;
    if (baseChanged) {
      const knownReturn = this.history.has(key);
      if (!knownReturn && this.presentationId && state?.presentationId === this.presentationId && this.lastVerified?.generation !== this.generation) {
        // If the previous item never produced a verified snapshot, there is no
        // trustworthy fingerprint to compare against. Stable reads of the new
        // same-UUID item cannot manufacture that missing transition evidence.
        this.blockedSameUuidBaseKey = baseKey;
      } else {
        this.blockedSameUuidBaseKey = null;
      }
      this.explicitUuidTransitionBaseKey = this.presentationId && state?.presentationId && state.presentationId !== this.presentationId
        ? baseKey
        : null;
      this.outputBaseKey = baseKey;
      // A null-output/media gap is itself a context change, not evidence that
      // the previously active presentation identity never existed. Preserve
      // the last concrete UUID so a later same-UUID item cannot be verified
      // from stability alone after the gap.
      if (state?.presentationId) this.presentationId = state.presentationId;
    }
    if (key !== this.outputKey) {
      this.previousFingerprint = this.lastVerified?.presentationId === state.presentationId && this.lastVerified.outputKey !== key
        ? this.lastVerified.fingerprint : null;
      this.valid = false;
      this.outputKey = key;
      this.generation += 1;
      this.candidate = null;
    }
    if (baseChanged) {
      // UUID change only proves this target for the generation in which the
      // playlist/output identity changed. Do not let that evidence leak into a
      // later arrangement update on the same item.
      this.explicitUuidTransitionGeneration = this.explicitUuidTransitionBaseKey === baseKey
        ? this.generation
        : null;
    }
    return this.generation;
  }

  verify(state: CanonicalState, responsePresentationId: string | null, fingerprint: string, expectedGeneration: number, allowed: boolean): ArrangementVerification {
    const key = arrangementOutputKey(state);
    const generation = this.generation;
    const rejected = (count = 0): ArrangementVerification => ({ verified: false, count, transitionGeneration: generation });
    // A late response from an obsolete query must not reset a new candidate.
    if (state.identityCoherent === false || key !== this.outputKey || expectedGeneration !== generation) return rejected();
    const previouslyValid = this.valid;
    this.valid = false;
    if (!allowed || !state.presentationId || responsePresentationId !== state.presentationId) {
      this.candidate = null;
      return rejected();
    }
    if (this.blockedSameUuidBaseKey === arrangementOutputBaseKey(state)) {
      this.candidate = null;
      return rejected();
    }

    if (this.conflictsWithHistory(key, state.presentationId, fingerprint) || (this.previousFingerprint !== null && fingerprint === this.previousFingerprint)) {
      this.candidate = null;
      return rejected();
    }
    if (previouslyValid && this.lastVerified?.outputKey === key && this.lastVerified.generation === generation && this.lastVerified.fingerprint === fingerprint) {
      this.valid = true;
      return { verified: true, count: Math.max(2, this.candidate?.count ?? 0), transitionGeneration: generation };
    }
    const baseKey = arrangementOutputBaseKey(state);
    if (this.explicitUuidTransitionBaseKey === baseKey && this.explicitUuidTransitionGeneration === generation
      && this.lastVerified?.generation !== generation) {
      this.recordVerified({ outputKey: key, presentationId: state.presentationId, fingerprint, generation });
      this.candidate = null;
      return { verified: true, count: 1, transitionGeneration: generation };
    }

    const previous = this.lastVerified;
    const transitioned = previous !== null && previous.generation !== generation;
    if (transitioned && previous.outputKey !== key && previous.presentationId === state.presentationId && previous.fingerprint === fingerprint) {
      // Same UUID plus the previous fingerprint is indistinguishable from a
      // stale active-presentation response, no matter how often it repeats.
      this.candidate = null;
      return rejected();
    }

    if (transitioned && previous.presentationId !== state.presentationId) {
      // An explicit UUID change is strong transition evidence; do not wait for
      // a fingerprint change as well.
      this.recordVerified({ outputKey: key, presentationId: state.presentationId, fingerprint, generation });
      this.candidate = null;
      return { verified: true, count: 1, transitionGeneration: generation };
    }

    const playlistScoped = state.playlistId !== null || state.playlistItemId !== null || state.playlistItemIndex !== null;
    if (!playlistScoped && !previous) {
      this.recordVerified({ outputKey: key, presentationId: state.presentationId, fingerprint, generation });
      this.candidate = null;
      return { verified: true, count: 1, transitionGeneration: generation };
    }

    const sameCandidate = this.candidate?.outputKey === key
      && this.candidate.presentationId === state.presentationId
      && this.candidate.fingerprint === fingerprint
      && this.candidate.generation === generation;
    const count = sameCandidate ? this.candidate!.count + 1 : 1;
    this.candidate = { outputKey: key, presentationId: state.presentationId, fingerprint, generation, count };
    const verified = count >= 2;
    if (verified) this.recordVerified({ outputKey: key, presentationId: state.presentationId, fingerprint, generation });
    return { verified, count, transitionGeneration: generation };
  }

  private recordVerified(value: VerifiedArrangement): void {
    this.lastVerified = value;
    this.valid = true;
    this.history.set(value.outputKey, value);
  }

  private conflictsWithHistory(key: string, presentationId: string, fingerprint: string): boolean {
    const known = this.history.get(key);
    if (known?.fingerprint === fingerprint) return false;
    return Array.from(this.history.values()).some((entry) => entry.outputKey !== key && entry.presentationId === presentationId && entry.fingerprint === fingerprint);
  }

  conflictsWithPlaylistTarget(context: PlaylistItemContext, fingerprint: string): boolean {
    if (!context.presentationId) return true;
    const key = JSON.stringify([context.playlistId, context.playlistItemId, Number(context.playlistItemIndex), context.presentationId, context.arrangementName]);
    return this.conflictsWithHistory(key, context.presentationId, fingerprint);
  }

  isVerified(state: CanonicalState, fingerprint: string, expectedGeneration: number): boolean {
    const key = arrangementOutputKey(state);
    return this.valid && state.identityCoherent !== false && expectedGeneration === this.generation
      && key === this.outputKey
      && this.lastVerified?.outputKey === key
      && this.lastVerified.generation === this.generation
      && this.lastVerified.presentationId === state.presentationId
      && this.lastVerified.fingerprint === fingerprint;
  }
}

/**
 * React Query owns the raw wire snapshot; `latestState` is the same snapshot
 * enriched with playlist-item/arrangement context. Commands need both: the
 * wire identity must be fresh, but an enriched item must not disappear just
 * because the root query completed before the detail query. Preserve detail
 * only when it belongs to that exact raw output identity.
 */
function commandState(raw: CanonicalState | null | undefined, enriched: CanonicalState | null | undefined): CanonicalState | null {
  if (!raw) return enriched ?? null;
  if (!enriched || sameCanonicalOutputIdentity(raw, enriched) === false) return raw;
  return {
    ...raw,
    arrangementName: enriched.arrangementName,
    playlistItem: enriched.playlistItem,
  };
}

type CueResolution =
  | { status: 'matched'; cueIndex: number }
  | { status: 'not-found' }
  | { status: 'ambiguous' };

function neighborMatches(target: PresentationCueTarget, slide: Slide): boolean {
  let hasNeighbor = false;
  if (target.previousCueKey !== null) {
    hasNeighbor = true;
    if (slide.previousCueKey !== target.previousCueKey) return false;
  }
  if (target.nextCueKey !== null) {
    hasNeighbor = true;
    if (slide.nextCueKey !== target.nextCueKey) return false;
  }
  return hasNeighbor;
}

/**
 * A runtime may omit the active presentation UUID. In that case the payload
 * itself is only useful as transition evidence when it is stable and differs
 * from the arrangement observed before activating the playlist item.
 */
async function readActiveArrangementBaseline(client: ProPresenterClient, parentSignal?: AbortSignal): Promise<{ fingerprint: string; presentationId: string | null }> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  parentSignal?.addEventListener('abort', abort, { once: true });
  const timeout = globalThis.setTimeout(() => controller.abort(), ACTIVE_ARRANGEMENT_BASELINE_TIMEOUT_MS);
  try {
    const response = await client.activePresentation(controller.signal);
    return { fingerprint: arrangementFingerprint(flattenSlides(response, 'active-arrangement')), presentationId: presentationIdOf(response) };
  } finally {
    globalThis.clearTimeout(timeout);
    parentSignal?.removeEventListener('abort', abort);
  }
}

/**
 * Re-identifies a cue in the selected active arrangement without assuming
 * that the generic presentation order and arrangement order are identical.
 * A numeric source index is only a final, content-validated fallback for an
 * item with no explicit arrangement. Duplicate content remains ambiguous
 * unless its structure or optional runtime UUID disambiguates it.
 */
export function resolveActiveCueIndex(_context: PlaylistItemContext, target: PresentationCueTarget, slides: Slide[]): CueResolution {
  if (target.cueUuid) {
    const uuidMatches = slides.filter((slide) => slide.cueUuid === target.cueUuid);
    if (uuidMatches.length === 1) return { status: 'matched', cueIndex: uuidMatches[0].cueIndex };
    if (uuidMatches.length > 1) return { status: 'ambiguous' };
    // If the active response carries cue UUIDs, a different UUID is stronger
    // evidence than a coincidentally equal text/label.
    if (slides.some((slide) => slide.cueUuid !== null)) return { status: 'not-found' };
  }

  const targetContent = cueContentKey(target);
  // An index is reliable within the exact verified source snapshot, not across
  // arrangements. Group occurrence and offset are derived from array order.
  if (target.sourceArrangementFingerprint && target.sourceArrangementFingerprint === arrangementFingerprint(slides)) {
    const exact = slides.find((slide) => slide.cueIndex === target.cueIndex && slide.groupKey === target.groupKey && cueContentKey(slide) === targetContent);
    if (exact) return { status: 'matched', cueIndex: exact.cueIndex };
  }
  if (target.groupFingerprint) {
    if ((target.groupFingerprintMultiplicity ?? 1) !== 1) return { status: 'ambiguous' };
    const matches = slides.filter((slide) => slide.groupFingerprint === target.groupFingerprint && slide.slideOffset === target.slideOffset && cueContentKey(slide) === targetContent);
    if (matches.length === 1) return { status: 'matched', cueIndex: matches[0].cueIndex };
    return { status: matches.length > 1 || slides.filter((slide) => cueContentKey(slide) === targetContent).length > 1 ? 'ambiguous' : 'not-found' };
  }
  const contentMatches = slides.filter((slide) => cueContentKey(slide) === targetContent);
  const sameName = contentMatches.filter((slide) => slide.groupName === target.groupName);
  const candidates = sameName.length ? sameName : contentMatches;
  if (candidates.length === 1) return { status: 'matched', cueIndex: candidates[0].cueIndex };
  if (candidates.length > 1) {
    const byNeighbors = candidates.filter((slide) => neighborMatches(target, slide));
    if (byNeighbors.length === 1) return { status: 'matched', cueIndex: byNeighbors[0].cueIndex };
    return { status: 'ambiguous' };
  }
  return { status: 'not-found' };
}

export async function readSnapshot(client: ProPresenterClient, revision: number, signal?: AbortSignal, onStatusDiagnostic?: (error: unknown | null) => void): Promise<CanonicalState> {
  // Position and playlist identity are required. Slide/layer status improves output
  // fidelity but must not make a healthy control session appear disconnected.
  const diagnostic = (error: unknown) => { if (signal?.aborted) throw error; return null; };
  // One immediate retry resolves the common boundary case without composing
  // fields from different moments. If both samples move, report only the
  // final authoritative position; the next poll fills in its paired metadata.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const position = await client.presentationPosition(signal);
    let statusError: unknown | null = null;
    let layerError: unknown | null = null;
    const [activePlaylist, status, layers] = await Promise.all([
      client.activePlaylist(signal),
      client.slideStatus(signal).catch((error) => { statusError = error; return diagnostic(error); }),
      client.layerStatus(signal).catch((error) => { layerError = error; return diagnostic(error); }),
    ]);
    onStatusDiagnostic?.(statusError ?? layerError);
    const [verifiedPosition, verifiedActivePlaylist] = await Promise.all([
      client.presentationPosition(signal),
      client.activePlaylist(signal),
    ]);
    if (samePosition(position, verifiedPosition) && sameActivePlaylist(activePlaylist, verifiedActivePlaylist)) {
      return normalizeCanonicalState({ revision, position: verifiedPosition, activePlaylist: verifiedActivePlaylist, status, layers });
    }
    if (attempt === 1) {
      return normalizeCanonicalState({ revision, position: verifiedPosition, activePlaylist: { presentation: null, announcements: null } as typeof activePlaylist, status: null, layers: null, identityCoherent: false });
    }
  }
  throw new Error('Unreachable canonical snapshot state');
}

export function ProPresenterSessionProvider({ settings, children }: { settings: ConnectionSettings; children: React.ReactNode }) {
  return <SessionProviderInstance key={apiBase(settings)} settings={settings}>{children}</SessionProviderInstance>;
}

function SessionProviderInstance({ settings, children }: { settings: ConnectionSettings; children: React.ReactNode }) {
  const base = apiBase(settings);
  const sessionLifetime = useRef(new AbortController());
  useEffect(() => {
    if (sessionLifetime.current.signal.aborted) sessionLifetime.current = new AbortController();
    const lifetime = sessionLifetime.current;
    return () => lifetime.abort();
  }, []);
  const client = useMemo(() => new ProPresenterClient(base), [base]); const queryClient = useQueryClient();
  const revision = useRef(0);
  const accepted = useRef<{ base: string; state: CanonicalState | null }>({ base, state: null });
  const lastSuccessfulPollAt = useRef<number | null>(null);
  const statusDiagnostic = useRef<unknown | null>(null);
  const [, setHealthTick] = useState(0);
  const root = useQuery({
    queryKey: sessionKey(base),
    queryFn: async ({ signal }) => {
      if (accepted.current.base !== base) {
        accepted.current = { base, state: null };
        lastSuccessfulPollAt.current = null;
        statusDiagnostic.current = null;
      }
      const candidate = await readSnapshot(client, ++revision.current, signal, (error) => { statusDiagnostic.current = error; });
      const state = acceptCanonicalSnapshot(accepted.current.state, candidate);
      accepted.current.state = state;
      lastSuccessfulPollAt.current = Date.now();
      return state;
    },
    refetchInterval: POLLING_INTERVAL_MS,
    refetchIntervalInBackground: false,
    retry: 1,
    retryDelay: 250,
  });
  useEffect(() => {
    if (lastSuccessfulPollAt.current === null) return undefined;
    const remaining = 5_000 - (Date.now() - lastSuccessfulPollAt.current);
    if (remaining <= 0) return undefined;
    const timer = globalThis.setTimeout(() => setHealthTick((value) => value + 1), remaining + 10);
    return () => globalThis.clearTimeout(timer);
  }, [root.isError, root.data?.revision]);
  const playlist = useQuery({ queryKey: ['propresenter-playlist-detail', base, root.data?.playlistId], queryFn: ({ signal }) => client.playlist(root.data!.playlistId!, signal), enabled: Boolean(root.data?.playlistId), retry: 1, retryDelay: 250, refetchInterval: 2_000 });
  const canonical = root.data ?? (accepted.current.base === base ? accepted.current.state : null);
  const state = useMemo(() => canonical ? enrichPlaylistContext(canonical, playlist.data ?? null) : null, [canonical, playlist.data]);
  const connection = connectionHealth(root, state, lastSuccessfulPollAt.current, Date.now(), statusDiagnostic.current);
  const latestState = useRef<CanonicalState | null>(null);
  const [arrangementVerifier] = useState(() => new ArrangementTransitionVerifier());
  const arrangementGeneration = arrangementVerifier.generationFor(state);
  useLayoutEffect(() => {
    latestState.current = state;
    arrangementVerifier.observe(state);
  }, [state, arrangementVerifier]);
  const commandEpoch = useRef(0); const uncertain = useRef<string | null>(null); const [blocked, setBlocked] = useState(false);
  const commandTail = useRef<Promise<void>>(Promise.resolve()); const commandReconciliation = useRef<Promise<void> | null>(null); const reconciliationQueued = useRef(false); const queuedCommands = useRef(0); const [pending, setPending] = useState(false); const [commandError, setCommandError] = useState<string | null>(null);
  const commands = useMemo<ProPresenterCommands>(() => {
    const scheduleReconciliation = (lifetime: AbortController) => {
      if (lifetime.signal.aborted) return;
      if (commandReconciliation.current) {
        // A read already in flight may observe an intermediate device state.
        // Remember the later command so a final read is started when it ends.
        reconciliationQueued.current = true;
        return;
      }
      const task = queryClient.refetchQueries({ queryKey: sessionKey(base), type: 'active' }).catch(() => undefined);
      const tracked = task.finally(() => {
        if (commandReconciliation.current !== tracked) return;
        commandReconciliation.current = null;
        if (reconciliationQueued.current) {
          reconciliationQueued.current = false;
          scheduleReconciliation(lifetime);
        }
      });
      commandReconciliation.current = tracked;
    };
    const run = async (command: (deadline: number, signal: AbortSignal) => Promise<void>) => {
      const sessionAbort = sessionLifetime.current;
      if (uncertain.current) throw commandFailure(uncertain.current, '/v1/trigger');
      const epoch = commandEpoch.current;
      if (sessionAbort.signal.aborted) throw commandFailure('이전 연결의 명령은 실행하지 않습니다.', '/v1/trigger');
      if (queuedCommands.current >= COMMAND_QUEUE_LIMIT) {
        const error = commandFailure('명령이 너무 빠르게 쌓였습니다. 잠시 후 다시 시도해 주세요.', '/v1/trigger');
        setCommandError(error.message);
        throw error;
      }
      const enqueuedAt = Date.now();
      const commandDeadline = enqueuedAt + COMMAND_TOTAL_DEADLINE_MS;
      queuedCommands.current += 1; setPending(true);
      let waiting = true;
      let released = false;
      let rejectWaiting!: (error: ProPresenterApiError) => void;
      const waitingFailure = new Promise<never>((_, reject) => { rejectWaiting = reject; });
      const releaseSlot = () => {
        if (released) return;
        released = true;
        queuedCommands.current -= 1;
        if (!sessionAbort.signal.aborted) setPending(queuedCommands.current > 0);
      };
      const stopWaiting = () => {
        waiting = false;
        globalThis.clearTimeout(waitingTimer);
        sessionAbort.signal.removeEventListener('abort', cancelWaiting);
      };
      const expireWaiting = (message: string) => {
        if (!waiting) return;
        stopWaiting();
        releaseSlot();
        const error = new ProPresenterApiError(message, '/v1/trigger', null, 'command', 'not-sent');
        if (!sessionAbort.signal.aborted && epoch === commandEpoch.current && !uncertain.current) setCommandError(message);
        rejectWaiting(error);
      };
      const cancelWaiting = () => expireWaiting('이전 연결의 명령은 실행하지 않습니다.');
      const waitingTimer = globalThis.setTimeout(() => expireWaiting('오래된 명령은 실행하지 않았습니다. 현재 상태를 확인한 뒤 다시 시도해 주세요.'), COMMAND_QUEUE_MAX_AGE_MS);
      sessionAbort.signal.addEventListener('abort', cancelWaiting, { once: true });
      const execute = async () => {
        // The caller may already have received a not-sent rejection. Keep the
        // FIFO chain intact, but never dispatch or release this slot twice.
        if (!waiting) return;
        stopWaiting();
        const controller = new AbortController();
        const cancelSession = () => controller.abort();
        sessionAbort.signal.addEventListener('abort', cancelSession, { once: true });
        const deadlineTimer = globalThis.setTimeout(() => controller.abort(), Math.max(1, commandDeadline - Date.now()));
        let commandStarted = false;
        try {
          if (epoch !== commandEpoch.current || uncertain.current) throw commandFailure('이전 명령의 실행 결과를 확인할 수 없어 대기 명령을 취소했습니다.', '/v1/trigger');
          setCommandError(null);
          if (sessionAbort.signal.aborted) throw commandFailure('이전 연결의 명령은 실행하지 않습니다.', '/v1/trigger');
          if (Date.now() - enqueuedAt >= COMMAND_QUEUE_MAX_AGE_MS) {
            throw commandFailure('오래된 명령은 실행하지 않았습니다. 현재 상태를 확인한 뒤 다시 시도해 주세요.', '/v1/trigger');
          }
          commandStarted = true;
          await command(commandDeadline, controller.signal);
        } catch (error) {
          const classified = error instanceof ProPresenterApiError && error.outcome;
          const failure = classified ? error : controller.signal.aborted || Date.now() >= commandDeadline
            ? new ProPresenterApiError('명령 처리 시간이 초과되어 추가 실행을 중단했습니다.', '/v1/trigger', null, 'command', 'not-sent')
            : error;
          const message = failure instanceof Error ? failure.message : 'ProPresenter 명령을 전달할 수 없습니다.';
          if (failure instanceof ProPresenterApiError && (failure.outcome === 'unknown' || failure.outcome === 'partial')) {
            commandEpoch.current += 1;
            uncertain.current = message;
            setBlocked(true);
          }
          if (epoch === commandEpoch.current || uncertain.current) setCommandError(uncertain.current ?? message);
          throw failure;
        } finally {
          globalThis.clearTimeout(deadlineTimer);
          sessionAbort.signal.removeEventListener('abort', cancelSession);
          // One completion schedules one coalesced reconciliation. If another
          // command finished while it was in flight, the scheduler performs a
          // final pass instead of duplicating this completion's read.
          if (commandStarted && !sessionAbort.signal.aborted) scheduleReconciliation(sessionAbort);
          releaseSlot();
        }
      };
      const result = commandTail.current.then(execute, execute);
      commandTail.current = result.catch(() => undefined);
      return Promise.race([result, waitingFailure]);
    };
    const waitForPlaylistContext = (context: PlaylistItemContext, commandDeadline: number, signal: AbortSignal): Promise<CanonicalState> => {
      if (signal.aborted) return Promise.reject(commandFailure('재생목록 전환 확인이 취소되었습니다.', '/v1/playlist/{playlist_id}/{index}/trigger'));
      const current = commandState(queryClient.getQueryData<CanonicalState>(sessionKey(base)), latestState.current);
      if (canonicalPlaylistItemMatches(current, context)) return Promise.resolve(current!);
      return new Promise<CanonicalState>((resolve, reject) => {
        let settled = false;
        let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
        const finish = (callback: () => void) => {
          if (settled) return;
          settled = true;
          if (timeout) globalThis.clearTimeout(timeout);
          unsubscribe();
          signal.removeEventListener('abort', onAbort);
          callback();
        };
        const onAbort = () => finish(() => reject(commandFailure(
          '명령 처리 시간이 초과되어 재생목록 항목 전환을 확인하지 못했습니다.',
          `/v1/playlist/${encodeURIComponent(context.playlistId)}/${context.playlistItemIndex}/trigger`,
        )));
        signal.addEventListener('abort', onAbort, { once: true });
        const unsubscribe = queryClient.getQueryCache().subscribe(() => {
          const candidate = queryClient.getQueryData<CanonicalState>(sessionKey(base));
          if (canonicalPlaylistItemMatches(candidate, context)) finish(() => resolve(candidate!));
        });
        const timeoutMs = Math.min(PLAYLIST_TRANSITION_TIMEOUT_MS, Math.max(1, commandDeadline - Date.now()));
        timeout = globalThis.setTimeout(() => finish(() => reject(commandFailure(
          '재생목록 항목 전환을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.',
          `/v1/playlist/${encodeURIComponent(context.playlistId)}/${context.playlistItemIndex}/trigger`,
        ))), timeoutMs);
        // Trigger one immediate canonical read. The normal 400ms poll remains
        // the fallback, while the cache subscription above accepts whichever
        // authoritative snapshot arrives first.
        void queryClient.refetchQueries({ queryKey: sessionKey(base), type: 'active' }).catch(() => undefined);
        const candidate = queryClient.getQueryData<CanonicalState>(sessionKey(base));
        if (canonicalPlaylistItemMatches(candidate, context)) finish(() => resolve(candidate!));
      });
    };
    const assertPlaylistItem = async (context: PlaylistItemContext, signal: AbortSignal) => {
      const detail = await client.playlist(context.playlistId, signal);
      const matches = normalizePlaylistItems(detail).filter((item) => item.id === context.playlistItemId);
      const item = matches[0];
      const indexMatches = normalizePlaylistItems(detail).filter((entry) => entry.index === context.playlistItemIndex);
      if (detail.id.uuid !== context.playlistId || matches.length !== 1 || indexMatches.length !== 1 || !item
        || item.index !== context.playlistItemIndex || item.type !== context.kind
        || item.presentationId !== context.presentationId || item.arrangementName !== context.arrangementName) {
        throw commandFailure('재생목록 항목이 변경되었습니다. 목록을 갱신한 뒤 다시 선택해 주세요.', '/v1/playlist/{playlist_id}/{index}/trigger');
      }
    };
    const triggerPlaylistCue = async (context: PlaylistItemContext, target: PresentationCueTarget, commandDeadline: number, signal: AbortSignal) => {
      if (signal.aborted || Date.now() >= commandDeadline) throw commandFailure('명령 처리 시간이 초과되어 실행을 중단했습니다.', '/v1/presentation/active/{index}/trigger');
      if (!context.presentationId) throw commandFailure('프레젠테이션이 아닌 재생목록 항목은 cue를 실행할 수 없습니다.', `/v1/playlist/${encodeURIComponent(context.playlistId)}/${context.playlistItemIndex}/trigger`);
      const cachedState = queryClient.getQueryData<CanonicalState>(sessionKey(base));
      const currentCommandState = commandState(cachedState, latestState.current);
      const alreadyActive = isActivePlaylistContext(currentCommandState, context) || isCurrentContext(currentCommandState, context);
      const needsActiveArrangementEvidence = alreadyActive && context.source === 'playlist';
      if (needsActiveArrangementEvidence && !target.sourceArrangementFingerprint) {
        throw commandFailure('현재 playlist arrangement의 최신 snapshot이 없어 cue를 안전하게 실행하지 않았습니다.', '/v1/presentation/active/{index}/trigger');
      }
      if (needsActiveArrangementEvidence && (!target.sourceArrangementFingerprint
        || target.sourceArrangementGeneration === undefined
        || target.sourceArrangementGeneration !== arrangementVerifier.currentGeneration
        || !currentCommandState
        || !arrangementVerifier.isVerified(currentCommandState, target.sourceArrangementFingerprint, target.sourceArrangementGeneration))) {
        throw commandFailure('현재 playlist arrangement snapshot이 전환 검증을 통과하지 않아 cue를 실행하지 않았습니다.', '/v1/presentation/active/{index}/trigger');
      }
      if (alreadyActive && (await client.layerStatus(signal)).slide !== true) throw commandFailure('슬라이드 출력 상태가 변경되어 실행하지 않았습니다.', '/v1/presentation/active/{index}/trigger');
      let baseline: { fingerprint: string; presentationId: string | null } | null = null;
      let activationAccepted = false;
      try {
      if (!alreadyActive) {
        // Capture the arrangement before the playlist transition. This is the
        // only safe way to reject a UUID-less stale payload that happens to
        // contain the same text as the requested cue.
        try {
          baseline = await readActiveArrangementBaseline(client, signal);
          if (baseline.presentationId && currentCommandState?.presentationId && baseline.presentationId !== currentCommandState.presentationId) baseline = null;
        } catch {
          // A missing baseline is deliberately conservative: an ID-less
          // payload after activation will not be trusted without it.
        }
        if (Date.now() >= commandDeadline) throw commandFailure('명령 처리 시간이 초과되어 실행을 중단했습니다.', '/v1/playlist/{playlist_id}/{index}/trigger');
        if (target.sourcePresentationFingerprint && !target.sourceArrangementFingerprint) {
          const detail = await client.presentation(context.presentationId, signal);
          const id = presentationIdOf(detail);
          if ((id !== null && id !== context.presentationId) || arrangementFingerprint(flattenSlides(detail, 'presentation')) !== target.sourcePresentationFingerprint) throw commandFailure('선택한 기본 cue 목록이 변경되었습니다. 다시 선택해 주세요.', '/v1/presentation/{uuid}');
        }
        await assertPlaylistItem(context, signal);
        if (signal.aborted || Date.now() >= commandDeadline) throw commandFailure('명령 처리 시간이 초과되었습니다.', '/v1/playlist/{playlist_id}/{index}/trigger');
        await client.triggerPlaylistItem(context.playlistId, context.playlistItemIndex, signal);
        activationAccepted = true;
        await waitForPlaylistContext(context, commandDeadline, signal);
      }
      const deadline = Math.min(Date.now() + ACTIVE_ARRANGEMENT_TIMEOUT_MS, commandDeadline);
      let cueIndex: number | null = null;
      let resolvedFingerprint: string | null = null;
      let unknownFingerprint: string | null = null;
      let unknownStableReads = 0;
      while (!signal.aborted && Date.now() < deadline && cueIndex === null) {
        const remaining = Math.max(1, deadline - Date.now());
        const abortController = new AbortController();
        const abortFromCommand = () => abortController.abort();
        signal.addEventListener('abort', abortFromCommand, { once: true });
        if (signal.aborted) abortFromCommand();
        const timeout = globalThis.setTimeout(() => abortController.abort(), remaining);
        try {
          const activePresentation = await client.activePresentation(abortController.signal);
          const activeSlides = flattenSlides(activePresentation, 'active-arrangement');
          const activeId = presentationIdOf(activePresentation);
          const requiresArrangementEvidence = Boolean(
            !alreadyActive && (baseline === null || baseline.presentationId === null || baseline.presentationId === context.presentationId || currentCommandState?.presentationId === context.presentationId),
          );
          const alreadyActiveArrangementFingerprint = needsActiveArrangementEvidence
            ? target.sourceArrangementFingerprint ?? null
            : null;
          if (activeId && activeId !== context.presentationId) {
            // The playlist item transition has been observed, but the active
            // presentation endpoint is still one state behind. Do not resolve
            // a cue against the old presentation.
            unknownFingerprint = null;
            unknownStableReads = 0;
          } else if (alreadyActiveArrangementFingerprint !== null) {
            // Canonical playlist/item state can lead the active-presentation
            // endpoint during an external or queued transition. A matching
            // presentation UUID is not enough when the same UUID is used by
            // more than one playlist arrangement. The rendered target carries
            // the arrangement snapshot it came from; wait for that exact
            // snapshot instead of resolving against stale same-UUID data.
            const fingerprint = arrangementFingerprint(activeSlides);
            if (activeId && activeId !== context.presentationId) {
              unknownFingerprint = null;
              unknownStableReads = 0;
            } else if (fingerprint === alreadyActiveArrangementFingerprint) {
              if (unknownFingerprint === fingerprint) unknownStableReads += 1;
              else {
                unknownFingerprint = fingerprint;
                unknownStableReads = 1;
              }
              if (unknownStableReads >= 2) {
                const resolution = resolveActiveCueIndex(context, target, activeSlides);
                if (resolution.status === 'matched') { cueIndex = resolution.cueIndex; resolvedFingerprint = fingerprint; }
                else if (resolution.status === 'ambiguous') throw commandFailure('활성 arrangement에서 선택한 cue를 하나로 식별할 수 없습니다.', '/v1/presentation/active/{index}/trigger');
                else throw commandFailure('선택한 cue를 현재 활성 arrangement에서 안전하게 식별할 수 없습니다.', '/v1/presentation/active/{index}/trigger');
              }
            } else {
              unknownFingerprint = null;
              unknownStableReads = 0;
            }
          } else if (!alreadyActive && (activeId === null || requiresArrangementEvidence)) {
            if (baseline === null) {
              // Without a pre-transition baseline there is no evidence that
              // this ID-less payload is the newly activated item. Never turn
              // a coincidental cue match into a live trigger.
              unknownFingerprint = null;
              unknownStableReads = 0;
            } else {
              const fingerprint = arrangementFingerprint(activeSlides);
              if (fingerprint === baseline.fingerprint || arrangementVerifier.conflictsWithPlaylistTarget(context, fingerprint)) {
                // This is still the pre-transition arrangement. Even a unique
                // cue match is unsafe until the active payload changes.
                unknownFingerprint = null;
                unknownStableReads = 0;
              } else {
                if (unknownFingerprint === fingerprint) unknownStableReads += 1;
                else {
                  unknownFingerprint = fingerprint;
                  unknownStableReads = 1;
                }
                // Require two consecutive post-transition payloads. A single
                // changed response can still be an in-flight transition.
                if (unknownStableReads >= 2) {
                  const resolution = resolveActiveCueIndex(context, target, activeSlides);
                  if (resolution.status === 'matched') { cueIndex = resolution.cueIndex; resolvedFingerprint = fingerprint; }
                  else if (resolution.status === 'ambiguous') {
                    throw commandFailure('활성 arrangement에서 선택한 cue를 하나로 식별할 수 없습니다.', '/v1/presentation/active/{index}/trigger');
                  } else {
                    throw commandFailure('선택한 cue를 현재 활성 arrangement에서 안전하게 식별할 수 없습니다.', '/v1/presentation/active/{index}/trigger');
                  }
                }
              }
            }
          } else if (activeId === null && alreadyActive && context.source === 'playlist') {
            // A canonical playlist item does not identify the arrangement in
            // /presentation/active. When that endpoint omits its UUID, a
            // stale payload from another arrangement cannot be distinguished
            // from the requested item. Refuse the numeric trigger instead of
            // risking the wrong cue. A failed command is safer than using a
            // numeric index against an unscoped active payload.
            throw commandFailure('활성 arrangement의 identity를 확인하지 못해 cue를 실행하지 않았습니다.', '/v1/presentation/active/{index}/trigger');
          } else {
            const resolution = resolveActiveCueIndex(context, target, activeSlides);
            if (resolution.status === 'matched') { cueIndex = resolution.cueIndex; resolvedFingerprint = arrangementFingerprint(activeSlides); }
            else if (resolution.status === 'ambiguous') {
              throw commandFailure('활성 arrangement에서 선택한 cue를 하나로 식별할 수 없습니다.', '/v1/presentation/active/{index}/trigger');
            } else if (activeId === context.presentationId || activeId === null) {
              throw commandFailure('선택한 cue를 현재 활성 arrangement에서 안전하게 식별할 수 없습니다.', '/v1/presentation/active/{index}/trigger');
            }
          }
        } catch (error) {
          if (Date.now() >= deadline) break;
          if (isTransientArrangementRead(error)) {
            await new Promise((resolve) => globalThis.setTimeout(resolve, Math.min(100, deadline - Date.now())));
            continue;
          }
          throw error;
        } finally {
          globalThis.clearTimeout(timeout);
          signal.removeEventListener('abort', abortFromCommand);
        }
        if (cueIndex === null && Date.now() < deadline) await new Promise((resolve) => globalThis.setTimeout(resolve, Math.min(100, deadline - Date.now())));
      }
      if (cueIndex === null) throw commandFailure('선택한 cue를 현재 활성 arrangement에서 안전하게 식별할 수 없습니다.', '/v1/presentation/active/{index}/trigger');
      if (signal.aborted || Date.now() >= commandDeadline) throw commandFailure('명령 처리 시간이 초과되어 실행을 중단했습니다.', '/v1/presentation/active/{index}/trigger');
      await assertPlaylistItem(context, signal);
      const finalPosition = await client.presentationPosition(signal);
      if (finalPosition.presentation_index?.presentation_id?.uuid !== context.presentationId) {
        throw commandFailure('cue 실행 직전에 현재 presentation이 변경되어 실행하지 않았습니다.', '/v1/presentation/active/{index}/trigger');
      }
      if (signal.aborted || Date.now() >= commandDeadline) throw commandFailure('명령 처리 시간이 초과되어 실행을 중단했습니다.', '/v1/presentation/active/{index}/trigger');
      const finalPlaylist = await client.activePlaylist(signal);
      if (finalPlaylist.presentation?.playlist?.uuid !== context.playlistId || finalPlaylist.presentation?.item?.uuid !== context.playlistItemId || finalPlaylist.presentation?.item?.index !== context.playlistItemIndex) {
        throw commandFailure('cue 실행 직전에 재생목록 항목이 변경되어 실행하지 않았습니다.', '/v1/presentation/active/{index}/trigger');
      }
      if (signal.aborted || Date.now() >= commandDeadline) throw commandFailure('명령 처리 시간이 초과되어 실행을 중단했습니다.', '/v1/presentation/active/{index}/trigger');
      if ((await client.layerStatus(signal)).slide !== true) throw commandFailure('슬라이드 출력 상태가 변경되어 실행하지 않았습니다.', '/v1/presentation/active/{index}/trigger');
      const finalActive = await client.activePresentation(signal);
      const finalActiveId = presentationIdOf(finalActive);
      const finalFingerprint = arrangementFingerprint(flattenSlides(finalActive, 'active-arrangement'));
      if ((finalActiveId && finalActiveId !== context.presentationId) || (resolvedFingerprint !== null && finalFingerprint !== resolvedFingerprint)) {
        throw commandFailure('cue 실행 직전에 active arrangement가 변경되어 실행하지 않았습니다.', '/v1/presentation/active/{index}/trigger');
      }
      // This endpoint takes an arrangement cue index. The playlist-scoped
      // endpoint takes a playlist item index and must not be used here.
      if (Date.now() >= commandDeadline) throw commandFailure('명령 처리 시간이 초과되어 실행을 중단했습니다.', '/v1/presentation/active/{index}/trigger');
      if (signal.aborted || Date.now() >= commandDeadline) throw commandFailure('명령 처리 시간이 초과되어 실행을 중단했습니다.', '/v1/presentation/active/{index}/trigger');
      await client.triggerActiveArrangementCue(cueIndex, signal);
      } catch (error) {
        if (!activationAccepted) throw error;
        const original = error instanceof ProPresenterApiError ? error : null;
        const detail = error instanceof Error ? error.message : '선택한 cue 실행을 완료하지 못했습니다.';
        throw new ProPresenterApiError('부분 성공: 재생목록 활성화 요청은 성공했으나 최종 cue를 확인하지 못했습니다. ' + detail,
          original?.path ?? '/v1/presentation/active/{index}/trigger', original?.status ?? null, original?.kind ?? 'command', 'partial');
      }
    };
    const freshState = async (path: string, requireSlideOutput = false, commandDeadline = Date.now() + COMMAND_TOTAL_DEADLINE_MS, signal?: AbortSignal): Promise<CanonicalState> => {
      if (signal?.aborted || Date.now() >= commandDeadline) throw commandFailure('명령 처리 시간이 초과되어 현재 상태를 확인하지 못했습니다.', path);
      let current = commandState(queryClient.getQueryData<CanonicalState>(sessionKey(base)), latestState.current);
      if (!current || Date.now() - current.observedAt > COMMAND_STATE_MAX_AGE_MS) {
        const refresh = queryClient.refetchQueries({ queryKey: sessionKey(base), type: 'active' }).catch(() => undefined);
        if (signal) {
          await Promise.race([
            refresh,
            new Promise<void>((_, reject) => {
              const onAbort = () => reject(commandFailure('명령 처리 시간이 초과되어 현재 상태를 확인하지 못했습니다.', path));
              if (signal.aborted) onAbort();
              else signal.addEventListener('abort', onAbort, { once: true });
              refresh.finally(() => signal.removeEventListener('abort', onAbort)).catch(() => undefined);
            }),
          ]);
        } else {
          await refresh;
        }
        if (Date.now() >= commandDeadline) throw commandFailure('명령 처리 시간이 초과되어 현재 상태를 확인하지 못했습니다.', path);
        current = commandState(queryClient.getQueryData<CanonicalState>(sessionKey(base)), latestState.current);
      }
      if (!current || current.identityCoherent === false || Date.now() - current.observedAt > COMMAND_STATE_MAX_AGE_MS) throw commandFailure('현재 ProPresenter 상태가 오래되어 명령을 안전하게 실행할 수 없습니다.', path);
      if (requireSlideOutput && current.outputLayers?.slide !== true) throw commandFailure('슬라이드 출력 상태를 확인하지 못해 명령을 실행하지 않았습니다.', path);
      return current;
    };
    const revalidatePresentation = async (presentationId: string, path: string, signal: AbortSignal) => {
      const position = await client.presentationPosition(signal);
      const actual = position.presentation_index?.presentation_id?.uuid ?? null;
      if (actual !== presentationId) throw commandFailure('명령 직전에 현재 presentation이 변경되어 실행하지 않았습니다.', path);
    };
    return {
      pending, error: commandError, blocked, next: () => run((_, signal) => client.next(signal)), previous: () => run((_, signal) => client.previous(signal)),
      triggerPresentationCue: (context, target) => run(async (deadline, signal) => {
        const path = `/v1/presentation/active/${target.cueIndex}/trigger`;
        const current = await freshState(path, true, deadline, signal);
        if (!isCurrentContext(current, context)) throw commandFailure('현재 출력과 다른 presentation의 cue는 실행할 수 없습니다.', path);
        if (current.playlistId !== null || current.playlistItemId !== null) throw commandFailure('재생목록 항목의 enrichment가 완료되지 않아 숫자 cue를 실행하지 않았습니다.', path);
        if (!target.sourceArrangementFingerprint || target.sourceArrangementGeneration === undefined
          || !arrangementVerifier.isVerified(current, target.sourceArrangementFingerprint, target.sourceArrangementGeneration)) {
          throw commandFailure('검증된 현재 슬라이드 snapshot이 필요합니다.', path);
        }
        await revalidatePresentation(context.presentationId, path, signal);
        const active = await client.activePresentation(signal);
        const slides = flattenSlides(active, 'active-arrangement');
        if (presentationIdOf(active) !== context.presentationId || arrangementFingerprint(slides) !== target.sourceArrangementFingerprint
          || !slides.some((slide) => slide.cueIndex === target.cueIndex && slide.groupKey === target.groupKey && cueContentKey(slide) === cueContentKey(target))) {
          throw commandFailure('현재 슬라이드가 변경되어 실행하지 않았습니다.', path);
        }
        if ((await client.layerStatus(signal)).slide !== true) throw commandFailure('슬라이드 출력 상태가 변경되었습니다.', path);
        const playlist = await client.activePlaylist(signal);
        if (playlist.presentation?.playlist || playlist.presentation?.item) throw commandFailure('현재 재생목록이 변경되어 실행하지 않았습니다.', path);
        if (signal.aborted || Date.now() >= deadline) throw commandFailure('명령 처리 시간이 초과되었습니다.', path);
        await client.triggerActiveArrangementCue(target.cueIndex, signal);
      }),
      triggerPlaylistCue: (context, target) => run((deadline, signal) => triggerPlaylistCue(context, target, deadline, signal)),
      triggerPlaylistItem: (context) => run(async (deadline, signal) => {
        await assertPlaylistItem(context, signal);
        if (signal.aborted || Date.now() >= deadline) throw commandFailure('명령 처리 시간이 초과되었습니다.', '/v1/playlist/{playlist_id}/{index}/trigger');
        await client.triggerPlaylistItem(context.playlistId, context.playlistItemIndex, signal);
      }),
      triggerLibraryCue: (context, target) => run(async (deadline, signal) => {
        const path = '/v1/library/{library_id}/{presentation_id}/{index}/trigger';
        if (!target.sourcePresentationFingerprint) throw commandFailure('라이브러리 슬라이드 snapshot이 필요합니다.', path);
        const detail = await client.presentation(context.presentationId, signal);
        const actualId = presentationIdOf(detail);
        const slides = flattenSlides(detail, 'presentation');
        if ((actualId !== null && actualId !== context.presentationId) || arrangementFingerprint(slides) !== target.sourcePresentationFingerprint
          || !slides.some((slide) => slide.cueIndex === target.cueIndex && slide.groupKey === target.groupKey && cueContentKey(slide) === cueContentKey(target))) {
          throw commandFailure('라이브러리 슬라이드가 변경되었습니다. 다시 선택해 주세요.', path);
        }
        if (signal.aborted || Date.now() >= deadline) throw commandFailure('명령 처리 시간이 초과되었습니다.', path);
        await client.triggerLibraryCue(context.libraryName || context.libraryId, context.presentationId, target.cueIndex, signal);
      }),
      triggerActiveGroup: (group) => run(async (deadline, signal) => {
        const path = '/v1/presentation/active/group/{group_id}/trigger';
        if (!group || typeof group !== 'object') throw commandFailure('검증된 그룹 대상이 필요합니다.', path);
        const current = await freshState(path, true, deadline, signal);
        const target = group;
        if (target.verified !== true
          || target.transitionGeneration !== arrangementVerifier.currentGeneration
          || !arrangementVerifier.isVerified(current, target.arrangementFingerprint, target.transitionGeneration)
          || current.presentationId !== target.presentationId
          || (current.playlistItem?.cacheKey ?? null) !== target.playlistItemCacheKey) {
          throw commandFailure('화면이 전환 중이어서 이전 presentation의 그룹을 실행하지 않았습니다.', path);
        }
        {
          await revalidatePresentation(target.presentationId, path, signal);
          const active = await client.activePresentation(signal);
          const activeId = presentationIdOf(active);
          const activeSlides = flattenSlides(active, 'active-arrangement');
          const groupExists = activeSlides.some((slide) => slide.groupKey === target.groupKey && slide.groupIndex === target.index);
          if ((activeId && activeId !== target.presentationId) || arrangementFingerprint(activeSlides) !== target.arrangementFingerprint || !groupExists) throw commandFailure('현재 active arrangement에서 선택한 그룹을 확인하지 못했습니다.', path);
        }
        if (signal.aborted || Date.now() >= deadline) throw commandFailure('명령 처리 시간이 초과되어 실행을 중단했습니다.', path);
        if (Date.now() - target.fetchedAt > 3_000 || (await client.layerStatus(signal)).slide !== true) throw commandFailure('그룹 또는 슬라이드 출력 상태를 다시 확인해 주세요.', path);
        if (current.playlistItem) await assertPlaylistItem(current.playlistItem, signal);
        const finalPlaylist = await client.activePlaylist(signal);
        if ((finalPlaylist.presentation?.playlist?.uuid ?? null) !== current.playlistId || (finalPlaylist.presentation?.item?.uuid ?? null) !== current.playlistItemId || (finalPlaylist.presentation?.item?.index ?? null) !== current.playlistItemIndex) throw commandFailure('명령 직전에 재생목록 항목이 변경되었습니다.', path);
        if (signal.aborted || Date.now() >= deadline) throw commandFailure('명령 처리 시간이 초과되었습니다.', path);
        await client.triggerActivePresentationGroup(String(target.index), signal);
      }), clearError: () => { uncertain.current = null; setBlocked(false); setCommandError(null); },
    };
  }, [base, client, commandError, pending, blocked, queryClient]);
  const value = useMemo(() => ({ base, client, state, connection, commands, arrangementGeneration, arrangementVerifier }), [base, client, state, connection, commands, arrangementGeneration, arrangementVerifier]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
export function useProPresenterSession(): ProPresenterSession { const session = useContext(SessionContext); if (!session) throw new Error('ProPresenterSessionProvider가 필요합니다.'); return session; }

export function usePlaylists() { const { base, client } = useProPresenterSession(); return useQuery({ queryKey: ['propresenter-playlists', base], queryFn: ({ signal }) => client.playlists(signal).then(normalizePlaylistTree), retry: 1, refetchInterval: 5_000 }); }
export function usePlaylistItems(playlistId: string | null, enabled = true) { const { base, client, state } = useProPresenterSession(); return useQuery({ queryKey: ['propresenter-playlist-detail', base, playlistId], queryFn: ({ signal }) => client.playlist(playlistId!, signal), select: normalizePlaylistItems, enabled: enabled && Boolean(playlistId), retry: 1, refetchInterval: enabled && playlistId !== state?.playlistId ? 5_000 : false }); }
export function useLibraries() { const { base, client } = useProPresenterSession(); return useQuery({ queryKey: ['propresenter-libraries', base], queryFn: ({ signal }) => client.libraries(signal).then(normalizeLibraries), retry: 1, refetchInterval: 5_000 }); }
export function useLibraryItems(libraryId: string | null, libraryName: string | null = null, enabled = true) { const { base, client } = useProPresenterSession(); const requestId = libraryName || libraryId; return useQuery({ queryKey: ['propresenter-library-items', base, libraryId, requestId], queryFn: ({ signal }) => client.library(requestId!, signal).then(normalizeLibraryItems).catch((error) => libraryName && libraryId && error instanceof ProPresenterApiError && error.status === 404 ? client.library(libraryId, signal).then(normalizeLibraryItems) : Promise.reject(error)), enabled: enabled && Boolean(requestId), retry: 1, refetchInterval: enabled ? 5_000 : false }); }

export function usePresentationCues(context: PresentationContext | null | undefined, options: { enabled?: boolean } = {}) {
  const { base, client, state, arrangementVerifier, arrangementGeneration } = useProPresenterSession(); const activeArrangement = isCurrentContext(state, context); const cacheIdentity = activeArrangement ? context?.cacheKey : context?.presentationId;
  // Generic presentation details are independent of the playlist item. Share
  // that cache across repeated UUIDs, while active arrangement data remains
  // playlist-item scoped and therefore cannot leak between arrangements.
  return useQuery<PresentationCueData>({
    queryKey: ['propresenter-presentation-cues', base, cacheIdentity, activeArrangement ? 'active-arrangement' : 'presentation', activeArrangement ? arrangementGeneration : 'generic'],
    queryFn: async ({ signal }) => {
      if (!activeArrangement) return { slides: flattenSlides(await client.presentation(context!.presentationId!, signal), 'presentation'), snapshot: null };
      const response = await client.activePresentation(signal);
      const slides = flattenSlides(response, 'active-arrangement');
      const fingerprint = arrangementFingerprint(slides);
      const responsePresentationId = presentationIdOf(response);
      const contextStillCurrent = Boolean(state && context && isCurrentContext(state, context)
        && (context.source !== 'playlist' || state.playlistItem?.cacheKey === context.cacheKey));
      const verification = state
        ? arrangementVerifier.verify(state, responsePresentationId, fingerprint, arrangementGeneration, contextStillCurrent)
        : { verified: false, count: 0, transitionGeneration: arrangementGeneration };
      return {
        slides,
        snapshot: {
          slides,
          presentationId: responsePresentationId,
          playlistId: state?.playlistId ?? null,
          playlistItemId: state?.playlistItemId ?? null,
          playlistItemIndex: state?.playlistItemIndex ?? null,
          arrangementName: state?.arrangementName ?? null,
          playlistItemCacheKey: state?.playlistItem?.cacheKey ?? null,
          arrangementFingerprint: fingerprint,
          canonicalRevision: state?.revision ?? null,
          fetchGeneration: verification.count,
          transitionGeneration: verification.transitionGeneration,
          fetchedAt: Date.now(),
          verified: verification.verified,
        },
      };
    },
    enabled: Boolean(context?.presentationId) && options.enabled !== false,
    placeholderData: (previousData) => previousData,
    retry: 1,
    staleTime: activeArrangement ? 0 : 30_000,
    refetchInterval: activeArrangement ? 1_500 : false,
  });
}
export function useActivePresentationCues() {
  const { base, client, state, arrangementVerifier, arrangementGeneration } = useProPresenterSession(); const enabled = Boolean(state?.presentationId) && state?.outputLayers?.slide === true;
  return useQuery<ActiveCueSnapshot>({
    queryKey: ['propresenter-active-presentation-cues', base, state?.presentationId, state?.playlistItem?.cacheKey ?? 'unscoped', arrangementGeneration],
    queryFn: async ({ signal }) => {
      const response = await client.activePresentation(signal);
      const slides = flattenSlides(response, 'active-arrangement');
      const fingerprint = arrangementFingerprint(slides);
      const responsePresentationId = presentationIdOf(response);
      const playlistStable = state ? (state.playlistId === null && state.playlistItemId === null && state.playlistItemIndex === null
        ? true
        : state.playlistItem?.presentationId === state.presentationId && state.playlistItem.presentationId === responsePresentationId) : false;
      const verification = state
        ? arrangementVerifier.verify(state, responsePresentationId, fingerprint, arrangementGeneration, Boolean(state.outputLayers?.slide === true && playlistStable))
        : { verified: false, count: 0, transitionGeneration: arrangementGeneration };
      return {
        slides,
        presentationId: responsePresentationId,
        playlistId: state?.playlistId ?? null,
        playlistItemId: state?.playlistItemId ?? null,
        playlistItemIndex: state?.playlistItemIndex ?? null,
        arrangementName: state?.arrangementName ?? null,
        playlistItemCacheKey: state?.playlistItem?.cacheKey ?? null,
        arrangementFingerprint: fingerprint,
        canonicalRevision: state?.revision ?? null,
        fetchGeneration: verification.count,
        transitionGeneration: verification.transitionGeneration,
        fetchedAt: Date.now(),
        verified: verification.verified,
      };
    },
    enabled,
    placeholderData: (previousData) => previousData,
    retry: 1,
    refetchInterval: 1_500,
  });
}
export function playlistThumbnailUrl(base: string, context: PlaylistItemContext, cueIndex: number, quality: string): string { return `${base}/v1/playlist/${encodeURIComponent(context.playlistId)}/${context.playlistItemIndex}/thumbnail/${cueIndex}?quality=${quality}`; }
export function activePlaylistThumbnailUrl(base: string, context: PlaylistItemContext, cueIndex: number, quality: string): string { return `${base}/v1/playlist/active/presentation/${context.playlistItemIndex}/thumbnail/${cueIndex}?quality=${quality}`; }
export function presentationThumbnailUrl(base: string, context: PresentationContext | null | undefined, cueIndex: number | null, quality: string): string | null { if (!context?.presentationId || cueIndex === null || cueIndex < 0) return null; return context.source === 'playlist' ? playlistThumbnailUrl(base, context, cueIndex, quality) : `${base}/v1/presentation/${encodeURIComponent(context.presentationId)}/thumbnail/${cueIndex}?quality=${quality}`; }
export function genericPresentationThumbnailUrl(base: string, presentationId: string | null, cueIndex: number | null, quality: string): string | null { return presentationId && cueIndex !== null && cueIndex >= 0 ? `${base}/v1/presentation/${encodeURIComponent(presentationId)}/thumbnail/${cueIndex}?quality=${quality}` : null; }
export { currentCueIndex, asArrangementCueIndex };
