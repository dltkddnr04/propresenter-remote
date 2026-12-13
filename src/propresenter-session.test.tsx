/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProPresenterClient } from './propresenter-client';
import { ArrangementTransitionVerifier, ProPresenterSessionProvider, activePlaylistThumbnailUrl, readSnapshot, useActivePresentationCues, usePresentationCues, useProPresenterSession, type ProPresenterSession } from './propresenter-session';
import { arrangementFingerprint, asArrangementCueIndex, asPlaylistItemIndex, flattenSlides } from './propresenter';

const id = (uuid: string, name = uuid, index = 0) => ({ uuid, name, index });
const active = { presentation: { playlist: id('playlist-a'), item: id('item-a', 'Item A', 1) }, announcements: { playlist: null, item: null } };
const emptyActive = { presentation: { playlist: null, item: null }, announcements: { playlist: null, item: null } };
const layers = { video_input: false, media: false, slide: true, announcements: false, props: false, messages: false, audio: false };
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const cueTarget = (index: number, text: string, label: string, groupName = 'Group', groupOccurrence = 0, slideOffset = index, previousCueKey: string | null = null, nextCueKey: string | null = null, sourceArrangementFingerprint?: string, sourceArrangementGeneration?: number) => ({
  cueIndex: asArrangementCueIndex(index)!, text, notes: '', label, groupName, groupKey: `${groupOccurrence}:${groupName}`, cueUuid: null, groupOccurrence, slideOffset, previousCueKey, nextCueKey, ...(sourceArrangementFingerprint ? { sourceArrangementFingerprint, sourceArrangementGeneration } : {}),
});

function snapshotClient(positions: unknown[]) {
  return new ProPresenterClient('', async (input) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path === '/v1/presentation/slide_index') return response(positions.shift());
    if (path === '/v1/playlist/active') return response(active);
    if (path === '/v1/status/slide') return response({ current: { uuid: 'current', text: 'Current', notes: '' }, next: { uuid: 'next', text: 'Next', notes: '' } });
    if (path === '/v1/status/layers') return response(layers);
    throw new Error(`unexpected ${path}`);
  });
}

describe('canonical snapshot transitions', () => {
  it('recovers the same verified context after authoritative clear and rejects a known other arrangement', () => {
    const state = (item: string | null, arrangement: string | null) => ({
      playlistId: item ? 'playlist' : null, playlistItemId: item, playlistItemIndex: item ? asPlaylistItemIndex(item === 'a' ? 0 : item === 'b' ? 1 : 2) : null,
      presentationId: item ? 'x' : null, arrangementName: arrangement,
    } as unknown as import('./propresenter').CanonicalState);
    const verifier = new ArrangementTransitionVerifier();
    const a = state('a', 'Full');
    const b = state('b', 'Chorus');
    const c = state('c', 'Verse');
    let gen = verifier.observe(a);
    verifier.verify(a, 'x', 'full', gen, true);
    expect(verifier.verify(a, 'x', 'full', gen, true).verified).toBe(true);
    verifier.observe(state(null, null));
    gen = verifier.observe(a);
    verifier.verify(a, 'x', 'full', gen, true);
    expect(verifier.verify(a, 'x', 'full', gen, true).verified).toBe(true);
    gen = verifier.observe(b);
    verifier.verify(b, 'x', 'chorus', gen, true);
    expect(verifier.verify(b, 'x', 'chorus', gen, true).verified).toBe(true);
    gen = verifier.observe(c);
    for (let i = 0; i < 5; i++) expect(verifier.verify(c, 'x', 'full', gen, true).verified).toBe(false);
    verifier.verify(c, 'x', 'verse', gen, true);
    expect(verifier.verify(c, 'x', 'verse', gen, true).verified).toBe(true);
    expect(verifier.verify(c, 'x', 'full', gen, true).verified).toBe(false);
    expect(verifier.isVerified(c, 'verse', gen)).toBe(false);
  });
  it('requires a changed stable arrangement after a same-UUID item transition', () => {
    const makeState = (itemId: string, presentationId = 'presentation-x', arrangementName = 'Full') => ({
      playlistId: 'playlist-a', playlistItemId: itemId, playlistItemIndex: asPlaylistItemIndex(itemId === 'item-a' ? 0 : 1),
      presentationId, arrangementName,
    } as unknown as import('./propresenter').CanonicalState);
    const verifier = new ArrangementTransitionVerifier();
    const a = makeState('item-a');
    const aGeneration = verifier.observe(a);
    expect(verifier.verify(a, 'presentation-x', 'full-fingerprint', aGeneration, true).verified).toBe(false);
    expect(verifier.verify(a, 'presentation-x', 'full-fingerprint', aGeneration, true).verified).toBe(true);

    verifier.observe(null);
    const b = makeState('item-b', 'presentation-x', 'Chorus Only');
    const bGeneration = verifier.observe(b);
    for (let read = 0; read < 5; read += 1) {
      expect(verifier.verify(b, 'presentation-x', 'full-fingerprint', bGeneration, true).verified).toBe(false);
    }
    expect(verifier.verify(b, 'presentation-x', 'chorus-fingerprint', bGeneration, true).verified).toBe(false);
    expect(verifier.verify(b, 'presentation-x', 'chorus-fingerprint', bGeneration, true).verified).toBe(true);
    expect(verifier.isVerified(b, 'chorus-fingerprint', bGeneration)).toBe(true);
    for (let read = 0; read < 5; read += 1) {
      expect(verifier.verify(b, 'presentation-x', 'full-fingerprint', bGeneration, true).verified).toBe(false);
      expect(verifier.isVerified(b, 'full-fingerprint', bGeneration)).toBe(false);
    }
  });

  it('does not verify a same-UUID item transition when the previous arrangement was never verified', () => {
    const makeState = (itemId: string, arrangementName: string) => ({
      playlistId: 'playlist-a', playlistItemId: itemId, playlistItemIndex: asPlaylistItemIndex(itemId === 'item-a' ? 0 : 1),
      presentationId: 'presentation-x', arrangementName,
    } as unknown as import('./propresenter').CanonicalState);
    const verifier = new ArrangementTransitionVerifier();
    const a = makeState('item-a', 'Full');
    const aGeneration = verifier.observe(a);
    expect(verifier.verify(a, 'presentation-x', 'full-fingerprint', aGeneration, true).verified).toBe(false);
    expect(verifier.isVerified(a, 'full-fingerprint', aGeneration)).toBe(false);

    // A null-output/media gap must not erase the previous UUID evidence.
    verifier.observe(null);
    const b = makeState('item-b', 'Chorus Only');
    const bGeneration = verifier.observe(b);
    for (let read = 0; read < 5; read += 1) {
      expect(verifier.verify(b, 'presentation-x', 'chorus-fingerprint', bGeneration, true).verified).toBe(false);
    }
    expect(verifier.isVerified(b, 'chorus-fingerprint', bGeneration)).toBe(false);
  });

  it('fails safe for identical arrangements and accepts an explicitly changed presentation UUID immediately', () => {
    const makeState = (itemId: string, presentationId: string) => ({
      playlistId: 'playlist-a', playlistItemId: itemId, playlistItemIndex: asPlaylistItemIndex(itemId === 'item-a' ? 0 : 1),
      presentationId, arrangementName: 'Arrangement',
    } as unknown as import('./propresenter').CanonicalState);
    const verifier = new ArrangementTransitionVerifier();
    const a = makeState('item-a', 'presentation-x');
    const genA = verifier.observe(a);
    verifier.verify(a, 'presentation-x', 'identical-fingerprint', genA, true);
    expect(verifier.verify(a, 'presentation-x', 'identical-fingerprint', genA, true).verified).toBe(true);
    const sameUuidB = makeState('item-b', 'presentation-x');
    const genSameUuid = verifier.observe(sameUuidB);
    for (let read = 0; read < 5; read += 1) {
      expect(verifier.verify(sameUuidB, 'presentation-x', 'identical-fingerprint', genSameUuid, true).verified).toBe(false);
    }

    const differentUuid = makeState('item-c', 'presentation-y');
    const genDifferentUuid = verifier.observe(differentUuid);
    expect(verifier.verify(differentUuid, 'presentation-y', 'same-payload-fingerprint', genDifferentUuid, true).verified).toBe(true);
  });

  it('keeps status, layers, and playlist metadata when the position pair is stable', async () => {
    const position = { presentation_index: { presentation_id: id('presentation-a'), index: 1 } };
    const state = await readSnapshot(snapshotClient([position, position]), 1);
    expect(state).toMatchObject({ presentationId: 'presentation-a', slideIndex: 1, playlistId: 'playlist-a', currentCue: { text: 'Current' }, outputLayers: { slide: true } });
  });

  it('retries a changed sample so a normal transition gets a coherent snapshot', async () => {
    const first = { presentation_index: { presentation_id: id('presentation-a'), index: 3 } };
    const second = { presentation_index: { presentation_id: id('presentation-b'), index: 0 } };
    const state = await readSnapshot(snapshotClient([first, second, second, second]), 2);
    expect(state.presentationId).toBe('presentation-b');
    expect(state.slideIndex).toBe(0);
    expect(state.playlistId).toBe('playlist-a');
    expect(state.currentCue).toMatchObject({ text: 'Current' });
    expect(state.outputLayers).toMatchObject({ slide: true });
  });

  it('does not expose mixed metadata when both coherent sampling attempts are crossed by transitions', async () => {
    const first = { presentation_index: { presentation_id: id('presentation-a'), index: 3 } };
    const second = { presentation_index: { presentation_id: id('presentation-b'), index: 0 } };
    const third = { presentation_index: { presentation_id: id('presentation-c'), index: 0 } };
    const fourth = { presentation_index: { presentation_id: id('presentation-d'), index: 0 } };
    const state = await readSnapshot(snapshotClient([first, second, third, fourth]), 3);
    expect(state.presentationId).toBe('presentation-d');
    expect(state.playlistId).toBeNull();
    expect(state.currentCue).toBeNull();
    expect(state.outputLayers).toBeNull();
  });
});

describe('thumbnail endpoint selection', () => {
  it('uses the active playlist thumbnail endpoint for the current playlist item', () => {
    const context = { source: 'playlist' as const, playlistId: 'playlist-a', playlistName: 'Playlist A', playlistItemId: 'item-a', playlistItemIndex: asPlaylistItemIndex(7)!, presentationId: 'presentation-a', arrangementName: null, kind: 'presentation' as const, name: 'Item A', cacheKey: 'playlist-a:item-a:7:presentation:default' };
    expect(activePlaylistThumbnailUrl('http://host:1025', context, 0, '256')).toBe('http://host:1025/v1/playlist/active/presentation/7/thumbnail/0?quality=256');
  });
});

describe('transport command deadlines', () => {
  it('bounds a response whose headers arrived but body never finishes', async () => {
    vi.useFakeTimers();
    try {
      const client = new ProPresenterClient('', async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
      })));
      const rejected = expect(client.presentationPosition()).rejects.toMatchObject({ kind: 'network' });
      await vi.advanceTimersByTimeAsync(2_500);
      await rejected;
    } finally { vi.useRealTimers(); }
  });

  it('does not dispatch a request when the parent signal is already aborted', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }));
    const controller = new AbortController();
    controller.abort();
    const client = new ProPresenterClient('', fetcher);
    await expect(client.next(controller.signal)).rejects.toMatchObject({ name: 'AbortError', outcome: 'not-sent' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('does not follow a redirect or retry an uncertain command', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      throw new TypeError('redirect or lost response');
    });
    const client = new ProPresenterClient('', fetcher);
    await expect(client.next()).rejects.toMatchObject({ outcome: 'unknown', kind: 'network' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects an unresponsive command even when its fetch ignores abort', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(() => new Promise<Response>(() => undefined));
      const client = new ProPresenterClient('', fetcher);
      const command = client.next();
      const rejected = expect(command).rejects.toMatchObject({ kind: 'network', path: '/v1/trigger/next', outcome: 'unknown' });

      await vi.advanceTimersByTimeAsync(2_500);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('shared command service', () => {
  let root: Root | null = null;
  let queryClient: QueryClient | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    queryClient?.clear(); queryClient = null;
    container?.remove(); container = null;
    vi.unstubAllGlobals(); vi.restoreAllMocks();
  });

  it('discards queued commands after an uncertain response until explicitly acknowledged', async () => {
    let writes = 0;
    let fail: (() => void) | null = null;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/trigger/next') {
        writes++;
        if (writes === 1) return new Promise<Response>((_, reject) => { fail = () => reject(new TypeError('lost response')); });
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-a'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response(emptyActive));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error('unexpected ' + path);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: 'device.local', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));
    const first = expect(session!.commands.next()).rejects.toMatchObject({ outcome: 'unknown' });
    const second = expect(session!.commands.next()).rejects.toMatchObject({ kind: 'command' });
    await vi.waitFor(() => expect(fail).not.toBeNull());
    fail!();
    await first; await second;
    expect(writes).toBe(1);
    await vi.waitFor(() => expect(session?.commands.blocked).toBe(true));
    expect(session!.commands.error).toContain('실행 여부 불명');
    await expect(session!.commands.next()).rejects.toMatchObject({ kind: 'command' });
    await act(async () => session!.commands.clearError());
    await expect(session!.commands.next()).resolves.toBeUndefined();
    expect(writes).toBe(2);
  });

  it('serializes rapid next commands instead of silently dropping the second input', async () => {
    const calls: string[] = [];
    const releases: Array<() => void> = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname; calls.push(path);
      if (path === '/v1/trigger/next') return new Promise<Response>((resolve) => releases.push(() => resolve(new Response(null, { status: 204 }))));
      if (path === '/v1/presentation/active/group/1/trigger') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-a'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response(emptyActive));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));
    const first = session!.commands.next(); const second = session!.commands.next();
    await vi.waitFor(() => expect(calls.filter((path) => path === '/v1/trigger/next')).toHaveLength(1));
    releases.shift()!(); await first;
    await vi.waitFor(() => expect(calls.filter((path) => path === '/v1/trigger/next')).toHaveLength(2));
    releases.shift()!(); await second;
    await expect(session!.commands.triggerActiveGroup({
      index: 1 as never,
      groupKey: '0:stale-group',
      presentationId: 'stale-presentation',
      playlistItemCacheKey: 'stale-item',
      arrangementFingerprint: 'stale-arrangement',
      transitionGeneration: session!.arrangementGeneration,
      verified: true,
      fetchedAt: Date.now(),
    })).rejects.toMatchObject({ kind: 'command' });
    await expect(session!.commands.triggerActiveGroup(1 as never)).rejects.toMatchObject({ kind: 'command' });
    expect(calls).not.toContain('/v1/presentation/active/group/1/trigger');
  });

  it('expires queued commands while the FIFO head is still running and releases their capacity', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-a'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response(emptyActive));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error('unexpected ' + path);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: 'device.local', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const next = vi.spyOn(session!.client, 'next').mockImplementationOnce(() => held).mockResolvedValue(undefined);
    vi.useFakeTimers();
    try {
      const first = session!.commands.next();
      const waiting = Array.from({ length: 7 }, () => session!.commands.next().catch((error) => error));
      await act(async () => { await Promise.resolve(); });
      expect(next).toHaveBeenCalledTimes(1);
      await expect(session!.commands.next()).rejects.toMatchObject({ kind: 'command' });
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      for (const outcome of await Promise.all(waiting)) expect(outcome).toMatchObject({ outcome: 'not-sent', kind: 'command' });
      expect(next).toHaveBeenCalledTimes(1);
      expect(session!.commands.pending).toBe(true);
      expect(session!.commands.blocked).toBe(false);
      const fresh = session!.commands.next();
      await act(async () => { release(); await first; await fresh; });
      expect(next).toHaveBeenCalledTimes(2);
      expect(session!.commands.pending).toBe(false);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('cancels queued commands on connection switch and leaves the new session usable', async () => {
    const commands: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/trigger/next') {
        commands.push(url.hostname);
        if (url.hostname === 'device-a.local') return new Promise<Response>(() => undefined);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (url.pathname === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-a'), index: 0 } }));
      if (url.pathname === '/v1/playlist/active') return Promise.resolve(response(emptyActive));
      if (url.pathname === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (url.pathname === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error('unexpected ' + url.pathname);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    const render = (host: string) => act(async () => root?.render(<React.StrictMode><QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host, port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider></React.StrictMode>));
    await render('device-a.local');
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));
    const first = session!.commands.next().catch((error) => error);
    const queued = session!.commands.next().catch((error) => error);
    await vi.waitFor(() => expect(commands).toEqual(['device-a.local']));
    await render('device-b.local');
    await expect(first).resolves.toBeInstanceOf(Error);
    await expect(queued).resolves.toBeInstanceOf(Error);
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));
    await expect(session!.commands.next()).resolves.toBeUndefined();
    expect(commands).toEqual(['device-a.local', 'device-b.local']);
  });

  it('accepts a valid enriched playlist group even when the root cache is raw', async () => {
    const calls: string[] = [];
    const livePlaylist = { uuid: 'playlist-b', name: 'Playlist B', index: 0 };
    const liveItem = { uuid: 'item-b', name: 'Presentation B', index: 2 };
    const bSlides = [{ text: 'B one', notes: '', label: '1' }, { text: 'B two', notes: '', label: '2' }];
    const bPresentation = { presentation: { id: id('presentation-b'), groups: [{ name: 'B group', color: null, slides: bSlides.map((slide) => ({ ...slide, enabled: true, color: null })) }], has_timeline: false, destination: 'presentation' as const } };
    const bFingerprint = arrangementFingerprint(flattenSlides(bPresentation, 'active-arrangement'));
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/presentation/active/group/0/trigger') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-b'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response({ presentation: { playlist: livePlaylist, item: liveItem }, announcements: { playlist: null, item: null } }));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      if (path === '/v1/playlist/playlist-b') return Promise.resolve(response({ id: livePlaylist, items: [{ id: liveItem, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-b', arrangement_name: 'Full' }, is_hidden: false, is_pco: false }] }));
      if (path === '/v1/presentation/active') return Promise.resolve(response(bPresentation));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    let activeCues: ReturnType<typeof useActivePresentationCues> | null = null;
    function Probe() { session = useProPresenterSession(); activeCues = useActivePresentationCues(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.state?.playlistItem?.cacheKey).toBe('playlist-b:item-b:2:presentation-b:Full'));
    await act(async () => { await queryClient?.invalidateQueries({ queryKey: ['propresenter-active-presentation-cues'] }); });
    await vi.waitFor(() => expect(activeCues?.data?.verified).toBe(true));

    const target = { index: 0 as never, groupKey: '0:B group', presentationId: 'presentation-b', playlistItemCacheKey: 'playlist-b:item-b:2:presentation-b:Full', arrangementFingerprint: bFingerprint, transitionGeneration: activeCues!.data!.transitionGeneration, fetchedAt: Date.now(), verified: true };
    await expect(session!.commands.triggerActiveGroup(target)).resolves.toBeUndefined();
    expect(calls.filter((path) => path === '/v1/presentation/active/group/0/trigger')).toHaveLength(1);

    await expect(session!.commands.triggerActiveGroup({ ...target, presentationId: 'presentation-a' })).rejects.toMatchObject({ kind: 'command' });
    await expect(session!.commands.triggerActiveGroup({ ...target, playlistItemCacheKey: 'playlist-b:item-other:3:presentation-b:Full' })).rejects.toMatchObject({ kind: 'command' });
    await expect(session!.commands.triggerActiveGroup({ ...target, arrangementFingerprint: 'different-arrangement' })).rejects.toMatchObject({ kind: 'command' });
  });

  it('bounds a command backlog and does not execute an old ninth command later', async () => {
    const calls: string[] = [];
    const releases: Array<() => void> = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/trigger/next') return new Promise<Response>((resolve) => releases.push(() => resolve(new Response(null, { status: 204 }))));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-a'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response(emptyActive));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    const commands = Array.from({ length: 9 }, () => session!.commands.next());
    await expect(commands[8]).rejects.toMatchObject({ kind: 'command' });
    for (let index = 0; index < 8; index += 1) {
      await vi.waitFor(() => expect(calls.filter((path) => path === '/v1/trigger/next')).toHaveLength(index + 1));
      releases.shift()!();
      await commands[index];
    }
    await expect(Promise.allSettled(commands)).resolves.toHaveLength(9);
    expect(calls.filter((path) => path === '/v1/trigger/next')).toHaveLength(8);
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
  });

  it('keeps FIFO command HTTP order without waiting for canonical reconciliation', async () => {
    let serverIndex = 0;
    let nextCalls = 0;
    let releaseFirstRefresh: (() => void) | null = null;
    const positionResponse = () => response({ presentation_index: { presentation_id: id('presentation-a'), index: serverIndex } });
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/trigger/next') {
        nextCalls += 1;
        if (nextCalls === 2) serverIndex = 2;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (path === '/v1/presentation/slide_index') {
        if (serverIndex === 0 && nextCalls === 1 && !releaseFirstRefresh) {
          return new Promise<Response>((resolve) => { releaseFirstRefresh = () => resolve(response({ presentation_index: { presentation_id: id('presentation-a'), index: 1 } })); });
        }
        return Promise.resolve(positionResponse());
      }
      if (path === '/v1/playlist/active') return Promise.resolve(response(emptyActive));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));
    const first = session!.commands.next();
    await vi.waitFor(() => expect(nextCalls).toBe(1));
    await vi.waitFor(() => expect(releaseFirstRefresh).not.toBeNull());
    const second = session!.commands.next();
    await Promise.resolve();
    await vi.waitFor(() => expect(nextCalls).toBe(2));
    releaseFirstRefresh!();
    await first;
    await second;
    await vi.waitFor(() => expect(session?.state?.slideIndex).toBe(2));
  });

  it('keeps a healthy session connected when only a command fails', async () => {
    let commandCount = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/trigger/next') {
        commandCount += 1;
        return Promise.resolve(new Response(null, { status: commandCount === 1 ? 404 : 204 }));
      }
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-a'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response(emptyActive));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));
    const refetchQueries = vi.spyOn(queryClient!, 'refetchQueries');
    await expect(session!.commands.next()).rejects.toMatchObject({ kind: 'http', path: '/v1/trigger/next' });
    await vi.waitFor(() => {
      expect(session?.connection.status).toBe('connected');
      expect(session?.commands.error).toContain('404');
      expect(session?.commands.pending).toBe(false);
    });
    expect(refetchQueries).toHaveBeenCalledTimes(1);
    await expect(session!.commands.next()).resolves.toBeUndefined();
    expect(commandCount).toBe(2);
    expect(refetchQueries).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
  });

  it('settles an active presentation cue command without leaving pending set', async () => {
    const calls: string[] = [];
    const currentContext = { source: 'active' as const, presentationId: 'presentation-a', name: 'Presentation A', cacheKey: 'active:presentation-a' };
    const payload = { presentation: { id: id('presentation-a'), groups: [{ name: 'Group', color: null, slides: [{ enabled: true, text: 'A', notes: '', label: '1' }] }] } };
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/presentation/active') return Promise.resolve(response(payload));
      if (path === '/v1/presentation/active/0/trigger') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-a'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response(emptyActive));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    let cues: ReturnType<typeof usePresentationCues> | null = null;
    function Probe() { session = useProPresenterSession(); cues = usePresentationCues(currentContext); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    await vi.waitFor(() => expect(cues?.data?.snapshot?.verified).toBe(true));
    await expect(session!.commands.triggerPresentationCue(currentContext, cueTarget(0, 'A', '1'))).rejects.toMatchObject({ kind: 'command' });
    expect(calls).not.toContain('/v1/presentation/active/0/trigger');
    const snapshot = cues!.data!.snapshot!;
    await expect(session!.commands.triggerPresentationCue(currentContext, { ...cues!.data!.slides[0], sourceArrangementFingerprint: snapshot.arrangementFingerprint, sourceArrangementGeneration: snapshot.transitionGeneration })).resolves.toBeUndefined();
    expect(calls).toContain('/v1/presentation/active/0/trigger');
    expect(session?.commands.pending).toBe(false);
  });

  it('keeps the command queue usable when post-command reconciliation fails', async () => {
    let positionReads = 0;
    let commandCount = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/trigger/next') {
        commandCount += 1;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (path === '/v1/presentation/slide_index') {
        positionReads += 1;
        return Promise.resolve(positionReads > 2 ? new Response(null, { status: 503 }) : response({ presentation_index: { presentation_id: id('presentation-a'), index: 0 } }));
      }
      if (path === '/v1/playlist/active') return Promise.resolve(response(emptyActive));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    await expect(session!.commands.next()).resolves.toBeUndefined();
    await expect(session!.commands.next()).resolves.toBeUndefined();
    expect(commandCount).toBe(2);
    expect(session?.commands.pending).toBe(false);
  });

  it('activates an inactive playlist item before triggering its authoritative arrangement cue', async () => {
    const calls: string[] = [];
    let live = { playlist: id('playlist-a'), item: id('item-a', 'Item A', 1) };
    let livePresentation = 'presentation-a';
    let liveIndex = 0;
    let failCueOnce = false;
    // The playlist's visible/default order is intentionally different from
    // the arrangement returned after item activation.
    const bSlides = [{ enabled: true, color: null, text: 'B slide 2', notes: '', label: '2' }, { enabled: true, color: null, text: 'B slide 1', notes: '', label: '1' }];
    const bArrangementFingerprint = arrangementFingerprint(flattenSlides({ groups: [{ name: 'Group', color: null, slides: bSlides }], has_timeline: false, destination: 'presentation' }, 'active-arrangement'));
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/playlist/playlist-a/2/trigger') {
        live = { playlist: id('playlist-a'), item: id('item-b', 'Item B', 2) }; livePresentation = 'presentation-b'; liveIndex = 0;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (path === '/v1/playlist/active/presentation/0/trigger') throw new Error('playlist active cue endpoint must not be used');
      if (path === '/v1/playlist/active/presentation/1/trigger') throw new Error('playlist active cue endpoint must not be used');
      if (path === '/v1/presentation/active/0/trigger') { if (failCueOnce) { failCueOnce = false; return Promise.resolve(new Response(null, { status: 503 })); } liveIndex = 0; return Promise.resolve(new Response(null, { status: 204 })); }
      if (path === '/v1/presentation/active/1/trigger') { if (failCueOnce) { failCueOnce = false; return Promise.resolve(new Response(null, { status: 503 })); } liveIndex = 1; return Promise.resolve(new Response(null, { status: 204 })); }
      if (path === '/v1/trigger/next') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id(livePresentation), index: liveIndex } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response({ presentation: { playlist: live.playlist, item: live.item }, announcements: { playlist: null, item: null } }));
      if (path === '/v1/playlist/playlist-a') return Promise.resolve(response({ id: id('playlist-a', 'Playlist A'), items: [
        { id: id('item-a', 'Item A', 1), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-a' }, is_hidden: false, is_pco: false },
        { id: id('item-b', 'Item B', 2), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-b', arrangement_name: 'Full' }, is_hidden: false, is_pco: false },
      ] }));
      if (path === '/v1/presentation/active') return Promise.resolve(response({ presentation: { id: id(livePresentation), groups: [{ name: 'Group', color: null, slides: livePresentation === 'presentation-b' ? bSlides : [{ text: 'A slide', notes: '', label: '1' }] }] } }));
      if (path === '/v1/presentation/presentation-b') return Promise.resolve(response({ groups: [{ name: 'Group', color: null, slides: bSlides }] }));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error(`unexpected ${path}`);
    }));
    const inactiveContext = { source: 'playlist' as const, playlistId: 'playlist-a', playlistName: 'Playlist A', playlistItemId: 'item-b', playlistItemIndex: asPlaylistItemIndex(2)!, presentationId: 'presentation-b', arrangementName: 'Full', kind: 'presentation' as const, name: 'Presentation B', cacheKey: 'playlist-a:item-b:2:presentation-b:Full' };
    let session: ProPresenterSession | null = null;
    let cues: ReturnType<typeof usePresentationCues> | null = null;
    function Probe() { session = useProPresenterSession(); cues = usePresentationCues(inactiveContext); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    await expect(session!.commands.triggerPlaylistCue(inactiveContext, cueTarget(1, 'B slide 2', '2'))).resolves.toBeUndefined();
    expect(calls).toContain('/v1/playlist/playlist-a/2/trigger');
    expect(calls).toContain('/v1/presentation/active/0/trigger');
    expect(calls).not.toContain('/v1/playlist/active/presentation/0/trigger');
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));

    await vi.waitFor(() => expect(session?.state?.playlistItemId).toBe('item-b'));
    await act(async () => { await queryClient?.invalidateQueries({ queryKey: ['propresenter-presentation-cues'] }); });
    await vi.waitFor(() => expect(cues?.data?.snapshot?.verified).toBe(true), { timeout: 4_000 });
    const arrangementGeneration = cues!.data!.snapshot!.transitionGeneration;
    expect(cues!.data!.snapshot!.arrangementFingerprint).toBe(bArrangementFingerprint);
    expect(arrangementGeneration).toBe(session!.arrangementGeneration);
    expect(session!.arrangementVerifier.isVerified(session!.state!, bArrangementFingerprint, arrangementGeneration)).toBe(true);
    const beforeActiveClick = calls.length;
    failCueOnce = true;
    await expect(session!.commands.triggerPlaylistCue(inactiveContext, cueTarget(0, 'B slide 1', '1', 'Group', 0, 0, null, null, bArrangementFingerprint, arrangementGeneration))).rejects.toMatchObject({ kind: 'http', path: '/v1/presentation/active/1/trigger' });
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
    expect(session!.arrangementGeneration).toBe(arrangementGeneration);
    expect(session!.arrangementVerifier.isVerified(session!.state!, bArrangementFingerprint, arrangementGeneration)).toBe(true);
    await act(async () => session!.commands.clearError());
    await expect(session!.commands.triggerPlaylistCue(inactiveContext, cueTarget(0, 'B slide 1', '1', 'Group', 0, 0, null, null, bArrangementFingerprint, arrangementGeneration))).resolves.toBeUndefined();
    expect(calls.slice(beforeActiveClick)).not.toContain('/v1/playlist/playlist-a/2/trigger');
    expect(calls).toContain('/v1/presentation/active/1/trigger');
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));

    const rapidFirst = session!.commands.triggerPlaylistCue(inactiveContext, cueTarget(1, 'B slide 2', '2', 'Group', 0, 1, null, null, bArrangementFingerprint, arrangementGeneration));
    const rapidSecond = session!.commands.triggerPlaylistCue(inactiveContext, cueTarget(0, 'B slide 1', '1', 'Group', 0, 0, null, null, bArrangementFingerprint, arrangementGeneration));
    await Promise.all([rapidFirst, rapidSecond]);
    expect(calls.filter((path) => path.startsWith('/v1/presentation/active/') && path.endsWith('/trigger')).slice(-2)).toEqual(['/v1/presentation/active/0/trigger', '/v1/presentation/active/1/trigger']);

    await expect(session!.commands.next()).resolves.toBeUndefined();
    expect(calls).toContain('/v1/trigger/next');
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
  });

  it('does not trigger a UUID-less stale arrangement during an inactive playlist transition', async () => {
    const calls: string[] = [];
    let livePresentation = 'presentation-a';
    let liveIndex = 0;
    let activeArrangementReads = 0;
    const staleSlides = [{ text: 'Target', notes: '', label: '1' }];
    const targetSlides = [{ text: 'Other', notes: '', label: '0' }, { text: 'Target', notes: '', label: '1' }];
    const playlist = { id: id('playlist-a', 'Playlist A'), items: [
      { id: id('item-a', 'Item A', 1), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-a' }, is_hidden: false, is_pco: false },
      { id: id('item-b', 'Item B', 2), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-b', arrangement_name: 'Full' }, is_hidden: false, is_pco: false },
    ] };
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/playlist/playlist-a/2/trigger') {
        livePresentation = 'presentation-b';
        liveIndex = 0;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (path === '/v1/presentation/active/0/trigger') throw new Error('stale arrangement cue must not be triggered');
      if (path === '/v1/presentation/active/1/trigger') { liveIndex = 1; return Promise.resolve(new Response(null, { status: 204 })); }
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id(livePresentation), index: liveIndex } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response({ presentation: { playlist: id('playlist-a'), item: id(livePresentation === 'presentation-b' ? 'item-b' : 'item-a', livePresentation === 'presentation-b' ? 'Item B' : 'Item A', livePresentation === 'presentation-b' ? 2 : 1) }, announcements: { playlist: null, item: null } }));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      if (path === '/v1/playlist/playlist-a') return Promise.resolve(response(playlist));
      if (path === '/v1/presentation/active') {
        activeArrangementReads += 1;
        // Read 1 is the pre-transition baseline. Read 2 is the stale A
        // payload after item activation. Reads 3 and 4 are stable B.
        const stale = activeArrangementReads <= 2;
        return Promise.resolve(response({ presentation: { groups: [{ name: 'Group', color: null, slides: stale ? staleSlides : targetSlides }] } }));
      }
      if (path === '/v1/presentation/presentation-b') return Promise.resolve(response({ groups: [{ name: 'Group', color: null, slides: targetSlides }] }));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    const context = { source: 'playlist' as const, playlistId: 'playlist-a', playlistName: 'Playlist A', playlistItemId: 'item-b', playlistItemIndex: asPlaylistItemIndex(2)!, presentationId: 'presentation-b', arrangementName: 'Full', kind: 'presentation' as const, name: 'Presentation B', cacheKey: 'playlist-a:item-b:2:presentation-b:Full' };
    await expect(session!.commands.triggerPlaylistCue(context, cueTarget(0, 'Target', '1'))).resolves.toBeUndefined();
    expect(activeArrangementReads).toBe(5);
    expect(calls).not.toContain('/v1/presentation/active/0/trigger');
    expect(calls).toContain('/v1/presentation/active/1/trigger');
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
  });

  it('waits through a stale explicit presentation UUID and trusts the target UUID immediately', async () => {
    const calls: string[] = [];
    let livePresentation = 'presentation-a';
    let activeArrangementReads = 0;
    const playlist = { id: id('playlist-a', 'Playlist A'), items: [
      { id: id('item-a', 'Item A', 1), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-a' }, is_hidden: false, is_pco: false },
      { id: id('item-b', 'Item B', 2), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-b', arrangement_name: 'Full' }, is_hidden: false, is_pco: false },
    ] };
    const groups = [{ name: 'Group', color: null, slides: [{ text: 'Target', notes: '', label: '1' }] }];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/playlist/playlist-a/2/trigger') { livePresentation = 'presentation-b'; return Promise.resolve(new Response(null, { status: 204 })); }
      if (path === '/v1/presentation/active/0/trigger') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id(livePresentation), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response({ presentation: { playlist: id('playlist-a'), item: id(livePresentation === 'presentation-b' ? 'item-b' : 'item-a', livePresentation === 'presentation-b' ? 'Item B' : 'Item A', livePresentation === 'presentation-b' ? 2 : 1) }, announcements: { playlist: null, item: null } }));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      if (path === '/v1/playlist/playlist-a') return Promise.resolve(response(playlist));
      if (path === '/v1/presentation/active') {
        activeArrangementReads += 1;
        if (activeArrangementReads === 1) return Promise.resolve(response({ presentation: { id: id('presentation-a'), groups } }));
        if (activeArrangementReads === 2) return Promise.resolve(response({ presentation: { id: id('presentation-a'), groups } }));
        if (activeArrangementReads >= 3) return Promise.resolve(response({ presentation: { id: id('presentation-b'), groups } }));
        throw new Error('target UUID should stop transition polling');
      }
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    const context = { source: 'playlist' as const, playlistId: 'playlist-a', playlistName: 'Playlist A', playlistItemId: 'item-b', playlistItemIndex: asPlaylistItemIndex(2)!, presentationId: 'presentation-b', arrangementName: 'Full', kind: 'presentation' as const, name: 'Presentation B', cacheKey: 'playlist-a:item-b:2:presentation-b:Full' };
    await expect(session!.commands.triggerPlaylistCue(context, cueTarget(0, 'Target', '1'))).resolves.toBeUndefined();
    expect(activeArrangementReads).toBe(4);
    expect(calls).toContain('/v1/presentation/active/0/trigger');
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
  });

  it('does not treat a same-UUID stale arrangement as the target playlist item', async () => {
    const calls: string[] = [];
    let liveItem = 'item-a';
    let activeArrangementReads = 0;
    const full = [{ name: 'Chorus', color: null, slides: [{ enabled: true, color: null, text: 'Target', notes: '', label: 'target' }, { enabled: true, color: null, text: 'Full only', notes: '', label: 'full' }] }];
    const chorusOnly = [{ name: 'Chorus', color: null, slides: [{ enabled: true, color: null, text: 'Intro', notes: '', label: 'intro' }, { enabled: true, color: null, text: 'Target', notes: '', label: 'target' }] }];
    const playlist = { id: id('playlist-a', 'Playlist A'), items: [
      { id: id('item-a', 'Full', 1), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-x', arrangement_name: 'Full' }, is_hidden: false, is_pco: false },
      { id: id('item-b', 'Chorus Only', 2), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-x', arrangement_name: 'Chorus Only' }, is_hidden: false, is_pco: false },
    ] };
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/playlist/playlist-a/2/trigger') { liveItem = 'item-b'; return Promise.resolve(new Response(null, { status: 204 })); }
      if (path === '/v1/presentation/active/0/trigger') throw new Error('same-UUID stale Full cue must not be triggered');
      if (path === '/v1/presentation/active/1/trigger') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-x'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response({ presentation: { playlist: id('playlist-a'), item: id(liveItem, liveItem === 'item-b' ? 'Chorus Only' : 'Full', liveItem === 'item-b' ? 2 : 1) }, announcements: { playlist: null, item: null } }));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      if (path === '/v1/playlist/playlist-a') return Promise.resolve(response(playlist));
      if (path === '/v1/presentation/active') {
        activeArrangementReads += 1;
        const groups = activeArrangementReads <= 2 ? full : chorusOnly;
        return Promise.resolve(response({ presentation: { id: id('presentation-x'), groups } }));
      }
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    const context = { source: 'playlist' as const, playlistId: 'playlist-a', playlistName: 'Playlist A', playlistItemId: 'item-b', playlistItemIndex: asPlaylistItemIndex(2)!, presentationId: 'presentation-x', arrangementName: 'Chorus Only', kind: 'presentation' as const, name: 'Chorus Only', cacheKey: 'playlist-a:item-b:2:presentation-x:Chorus Only' };
    await expect(session!.commands.triggerPlaylistCue(context, cueTarget(1, 'Target', 'target', 'Chorus', 0, 1))).resolves.toBeUndefined();
    expect(calls).not.toContain('/v1/presentation/active/0/trigger');
    expect(calls).toContain('/v1/presentation/active/1/trigger');
    expect(activeArrangementReads).toBeGreaterThanOrEqual(4);
  }, 10_000);

  it('rejects an already-active same-UUID cue without a verified UI arrangement snapshot', async () => {
    const calls: string[] = [];
    let activeArrangementReads = 0;
    const full = [{ name: 'Chorus', color: null, slides: [{ enabled: true, color: null, text: 'Target', notes: '', label: 'target' }, { enabled: true, color: null, text: 'Full only', notes: '', label: 'full' }] }];
    const chorusOnly = [{ name: 'Chorus', color: null, slides: [{ enabled: true, color: null, text: 'Intro', notes: '', label: 'intro' }, { enabled: true, color: null, text: 'Target', notes: '', label: 'target' }] }];
    const playlist = { id: id('playlist-a', 'Playlist A'), items: [
      { id: id('item-b', 'Chorus Only', 2), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-x', arrangement_name: 'Chorus Only' }, is_hidden: false, is_pco: false },
    ] };
    const targetFingerprint = arrangementFingerprint(flattenSlides({ groups: chorusOnly, has_timeline: false, destination: 'presentation' }, 'active-arrangement'));
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/presentation/active/0/trigger') throw new Error('same-UUID stale arrangement must not be triggered');
    if (path === '/v1/presentation/active/1/trigger') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-x'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response({ presentation: { playlist: id('playlist-a'), item: id('item-b', 'Chorus Only', 2) }, announcements: { playlist: null, item: null } }));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      if (path === '/v1/playlist/playlist-a') return Promise.resolve(response(playlist));
      if (path === '/v1/presentation/active') {
        activeArrangementReads += 1;
        const groups = activeArrangementReads === 1 ? full : chorusOnly;
        // The first response is stale Full and omits its UUID. Later reads
        // carry the target identity after the arrangement has settled.
        return Promise.resolve(response({ presentation: activeArrangementReads === 1 ? { groups } : { id: id('presentation-x'), groups } }));
      }
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    const context = { source: 'playlist' as const, playlistId: 'playlist-a', playlistName: 'Playlist A', playlistItemId: 'item-b', playlistItemIndex: asPlaylistItemIndex(2)!, presentationId: 'presentation-x', arrangementName: 'Chorus Only', kind: 'presentation' as const, name: 'Chorus Only', cacheKey: 'playlist-a:item-b:2:presentation-x:Chorus Only' };
    await expect(session!.commands.triggerPlaylistCue(context, cueTarget(1, 'Target', 'target', 'Chorus', 0, 1, null, null, targetFingerprint, session!.arrangementGeneration))).rejects.toMatchObject({ kind: 'command' });
    expect(calls).not.toContain('/v1/presentation/active/0/trigger');
    expect(calls).not.toContain('/v1/presentation/active/1/trigger');
    expect(activeArrangementReads).toBe(0);
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
  }, 10_000);

  it('fails boundedly without a pre-transition baseline instead of trusting a matching UUID-less cue', async () => {
    const calls: string[] = [];
    let livePresentation = 'presentation-a';
    let activeArrangementReads = 0;
    const playlist = { id: id('playlist-a', 'Playlist A'), items: [
      { id: id('item-a', 'Item A', 1), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-a' }, is_hidden: false, is_pco: false },
      { id: id('item-b', 'Item B', 2), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-b', arrangement_name: 'Full' }, is_hidden: false, is_pco: false },
    ] };
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/playlist/playlist-a/2/trigger') { livePresentation = 'presentation-b'; return Promise.resolve(new Response(null, { status: 204 })); }
      if (path === '/v1/presentation/active/0/trigger') throw new Error('an unverified UUID-less cue must not be triggered');
      if (path === '/v1/trigger/next') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id(livePresentation), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response({ presentation: { playlist: id('playlist-a'), item: id(livePresentation === 'presentation-b' ? 'item-b' : 'item-a', livePresentation === 'presentation-b' ? 'Item B' : 'Item A', livePresentation === 'presentation-b' ? 2 : 1) }, announcements: { playlist: null, item: null } }));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      if (path === '/v1/playlist/playlist-a') return Promise.resolve(response(playlist));
      if (path === '/v1/presentation/active') {
        activeArrangementReads += 1;
        if (activeArrangementReads === 1) return Promise.resolve(new Response(null, { status: 503 }));
        return Promise.resolve(response({ presentation: { groups: [{ name: 'Group', color: null, slides: [{ text: 'Target', notes: '', label: '1' }] }] } }));
      }
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    const context = { source: 'playlist' as const, playlistId: 'playlist-a', playlistName: 'Playlist A', playlistItemId: 'item-b', playlistItemIndex: asPlaylistItemIndex(2)!, presentationId: 'presentation-b', arrangementName: 'Full', kind: 'presentation' as const, name: 'Presentation B', cacheKey: 'playlist-a:item-b:2:presentation-b:Full' };
    await expect(session!.commands.triggerPlaylistCue(context, cueTarget(0, 'Target', '1'))).rejects.toMatchObject({ kind: 'command', outcome: 'partial' });
    expect(calls).not.toContain('/v1/presentation/active/0/trigger');
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
    await act(async () => session!.commands.clearError());
    await expect(session!.commands.next()).resolves.toBeUndefined();
    expect(session?.commands.pending).toBe(false);
  }, 10_000);

  it('releases pending after inactive playlist activation fails and accepts the next command', async () => {
    const calls: string[] = [];
    let moved = true;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/playlist/playlist-a') return Promise.resolve(response({ id: id('playlist-a'), items: [
        { id: id('item-a', 'Item A', 1), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-a' }, is_hidden: false, is_pco: false },
        { id: id('item-b', 'Item B', moved ? 3 : 2), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-b', arrangement_name: 'Full' }, is_hidden: false, is_pco: false },
      ] }));
      if (path === '/v1/playlist/playlist-a/2/trigger') return Promise.resolve(new Response(null, { status: 503 }));
      if (path === '/v1/trigger/next') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-a'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response(active));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    const context = { source: 'playlist' as const, playlistId: 'playlist-a', playlistName: 'Playlist A', playlistItemId: 'item-b', playlistItemIndex: asPlaylistItemIndex(2)!, presentationId: 'presentation-b', arrangementName: 'Full', kind: 'presentation' as const, name: 'Presentation B', cacheKey: 'playlist-a:item-b:2:presentation-b:Full' };
    const target = cueTarget(0, 'B slide', '1');
    await expect(session!.commands.triggerPlaylistCue(context, target)).rejects.toMatchObject({ kind: 'command' });
    expect(calls).not.toContain('/v1/playlist/playlist-a/2/trigger');
    moved = false;
    await expect(session!.commands.triggerPlaylistCue(context, target)).rejects.toMatchObject({ kind: 'http', path: '/v1/playlist/playlist-a/2/trigger', outcome: 'unknown' });
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
    await vi.waitFor(() => expect(session?.commands.error).toContain('503'));
    await act(async () => session!.commands.clearError());
    await expect(session!.commands.next()).resolves.toBeUndefined();
    expect(calls).toContain('/v1/trigger/next');
    expect(session?.commands.pending).toBe(false);
  });

  it('bounds playlist activation confirmation and leaves the queue usable', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/v1/playlist/playlist-a/2/trigger') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/trigger/next') return Promise.resolve(new Response(null, { status: 204 }));
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-a'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response(active));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      if (path === '/v1/playlist/playlist-a') return Promise.resolve(response({ id: id('playlist-a'), items: [{ id: id('item-b', 'Item B', 2), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-b', arrangement_name: 'Full' }, is_hidden: false, is_pco: false }] }));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));

    const context = { source: 'playlist' as const, playlistId: 'playlist-a', playlistName: 'Playlist A', playlistItemId: 'item-b', playlistItemIndex: asPlaylistItemIndex(2)!, presentationId: 'presentation-b', arrangementName: 'Full', kind: 'presentation' as const, name: 'Presentation B', cacheKey: 'playlist-a:item-b:2:presentation-b:Full' };
    const target = cueTarget(0, 'B slide', '1');
    await expect(session!.commands.triggerPlaylistCue(context, target)).rejects.toMatchObject({ kind: 'command' });
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
    expect(calls).not.toContain('/v1/playlist/active/presentation/0/trigger');
    await act(async () => session!.commands.clearError());
    await expect(session!.commands.next()).resolves.toBeUndefined();
    expect(session?.commands.pending).toBe(false);
  }, 10_000);

  it('releases pending on an ambiguous inactive cue and accepts the next command', async () => {
    let nextCalls = 0;
    const ambiguousGroups = [
      { name: 'Other Group A', color: null, slides: [{ enabled: true, color: null, text: 'Same', notes: '', label: '' }] },
      { name: 'Other Group B', color: null, slides: [{ enabled: true, color: null, text: 'Same', notes: '', label: '' }] },
    ];
    const ambiguousFingerprint = arrangementFingerprint(flattenSlides({ groups: ambiguousGroups, has_timeline: false, destination: 'presentation' }, 'active-arrangement'));
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/presentation/active') return Promise.resolve(response({ presentation: { id: id('presentation-b'), groups: ambiguousGroups } }));
      if (path === '/v1/trigger/next') { nextCalls += 1; return Promise.resolve(new Response(null, { status: 204 })); }
      if (path === '/v1/presentation/slide_index') return Promise.resolve(response({ presentation_index: { presentation_id: id('presentation-b'), index: 0 } }));
      if (path === '/v1/playlist/active') return Promise.resolve(response({ presentation: { playlist: id('playlist-a'), item: id('item-b', 'Item B', 2) }, announcements: { playlist: null, item: null } }));
      if (path === '/v1/playlist/playlist-a') return Promise.resolve(response({ id: id('playlist-a', 'Playlist A'), items: [{ id: id('item-b', 'Item B', 2), type: 'presentation', presentation_info: { presentation_uuid: 'presentation-b', arrangement_name: 'Full' }, is_hidden: false, is_pco: false }] }));
      if (path === '/v1/status/slide') return Promise.resolve(response({ current: null, next: null }));
      if (path === '/v1/status/layers') return Promise.resolve(response(layers));
      throw new Error(`unexpected ${path}`);
    }));
    let session: ProPresenterSession | null = null;
    function Probe() { session = useProPresenterSession(); return <span>{session.connection.status}</span>; }
    container = document.createElement('div'); document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    root = createRoot(container);
    await act(async () => root?.render(<QueryClientProvider client={queryClient}><ProPresenterSessionProvider settings={{ host: '172.30.1.51', port: 1025 }}><Probe /></ProPresenterSessionProvider></QueryClientProvider>));
    await vi.waitFor(() => expect(session?.connection.status).toBe('connected'));
    await vi.waitFor(() => expect(session?.state?.arrangementName).toBe('Full'));

    const context = { source: 'playlist' as const, playlistId: 'playlist-a', playlistName: 'Playlist A', playlistItemId: 'item-b', playlistItemIndex: asPlaylistItemIndex(2)!, presentationId: 'presentation-b', arrangementName: 'Full', kind: 'presentation' as const, name: 'Presentation B', cacheKey: 'playlist-a:item-b:2:presentation-b:Full' };
    const target = cueTarget(0, 'Same', '', 'Source Group', 0, 0, null, null, ambiguousFingerprint);
    await expect(session!.commands.triggerPlaylistCue(context, target)).rejects.toMatchObject({ kind: 'command' });
    await vi.waitFor(() => expect(session?.commands.pending).toBe(false));
    await expect(session!.commands.next()).resolves.toBeUndefined();
    expect(nextCalls).toBe(1);
    expect(session?.commands.pending).toBe(false);
  });
});
