/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './main';

const settings = { host: '172.30.1.51', port: 1025 };
const canonicalPaths = [
  '/v1/presentation/slide_index?chunked=false',
  '/v1/playlist/active?chunked=false',
  '/v1/status/slide?chunked=false',
  '/v1/status/layers?chunked=false',
];
const browsingPaths = ['/v1/playlists?chunked=false', '/v1/libraries?chunked=false'];
const apiOrigin = 'http://172.30.1.51:1025';
const canonicalUrls = canonicalPaths.map((path) => `${apiOrigin}${path}`);
const browsingUrls = browsingPaths.map((path) => `${apiOrigin}${path}`);

function responseFor(pathname: string): Response {
  if (pathname === '/v1/presentation/slide_index') {
    return new Response(JSON.stringify({ presentation_index: { index: 0, presentation_id: { uuid: 'presentation-a', name: 'A', index: 0 } } }), { status: 200 });
  }
  if (pathname === '/v1/playlist/active') {
    return new Response(JSON.stringify({ presentation: { playlist: null, item: null }, announcements: { playlist: null, item: null } }), { status: 200 });
  }
  if (pathname === '/v1/status/slide') {
    return new Response(JSON.stringify({ current: { uuid: 'current', text: 'Current', notes: '' }, next: null }), { status: 200 });
  }
  if (pathname === '/v1/status/layers') {
    return new Response(JSON.stringify({ video_input: false, media: false, slide: true, announcements: false, props: false, messages: false, audio: false }), { status: 200 });
  }
  if (pathname === '/v1/playlists' || pathname === '/v1/libraries') return new Response('[]', { status: 200 });
  return new Response('{}', { status: 200 });
}

describe('application bootstrap integration', () => {
  let appRoot: Root | null = null;
  let queryClient: QueryClient | null = null;
  let container: HTMLDivElement | null = null;
  const originalIsSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
  const originalPermissions = Object.getOwnPropertyDescriptor(navigator, 'permissions');

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.localStorage.clear();
    window.localStorage.setItem('propresenter-remote:connection', JSON.stringify(settings));
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  });

  afterEach(async () => {
    if (appRoot) {
      await act(async () => appRoot?.unmount());
      appRoot = null;
    }
    queryClient?.clear();
    queryClient = null;
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalIsSecureContext) Object.defineProperty(window, 'isSecureContext', originalIsSecureContext);
    else Reflect.deleteProperty(window, 'isSecureContext');
    if (originalPermissions) Object.defineProperty(navigator, 'permissions', originalPermissions);
    else Reflect.deleteProperty(navigator, 'permissions');
  });

  async function mountApp(permissionQuery: () => Promise<PermissionStatus>, responder: (pathname: string) => Response | Promise<Response> = responseFor): Promise<string[]> {
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(function (this: unknown, input: RequestInfo | URL): Promise<Response> {
      if (this !== globalThis) throw new TypeError('Illegal invocation');
      const url = new URL(String(input));
      requests.push(String(input));
      return Promise.resolve(responder(url.pathname));
    }));
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: vi.fn(permissionQuery) },
    });

    container = document.createElement('div');
    document.body.append(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 250, refetchOnWindowFocus: false } } });
    appRoot = createRoot(container);
    await act(async () => {
      appRoot?.render(<QueryClientProvider client={queryClient}><App /></QueryClientProvider>);
    });
    await vi.waitFor(() => {
      expect(requests).toEqual(expect.arrayContaining([...canonicalUrls, ...browsingUrls]));
      expect(container?.textContent).toContain('연결됨');
    });
    return requests;
  }

  it('mounts App with a native fetch receiver and starts canonical and browsing requests', async () => {
    const requests = await mountApp(async () => ({ state: 'granted' } as PermissionStatus));
    expect(requests).toEqual(expect.arrayContaining([...canonicalUrls, ...browsingUrls]));
    expect(container?.querySelector('.top-live-badge')?.className).toContain('connection-connected');
    expect(container?.querySelector('.top-live-badge .status-dot')?.className).toContain('connected');
  });

  it('selects the canonical active playlist for the initial workspace without a click', async () => {
    const playlist = { uuid: 'playlist-live', name: 'Live Playlist', index: 0 };
    const playlistItem = { uuid: 'item-live', name: 'Live Presentation', index: 0 };
    const presentation = { presentation: { groups: [{ name: 'Group', color: null, slides: [{ text: 'Live slide', notes: '', label: '' }] }] } };
    const responder = (pathname: string) => {
      if (pathname === '/v1/presentation/slide_index') return new Response(JSON.stringify({ presentation_index: { index: 0, presentation_id: { uuid: 'presentation-live', name: 'Live Presentation', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/playlist/active') return new Response(JSON.stringify({ presentation: { playlist, item: playlistItem }, announcements: { playlist: null, item: null } }), { status: 200 });
      if (pathname === '/v1/playlists') return new Response(JSON.stringify([{ id: playlist, type: 'playlist' }]), { status: 200 });
      if (pathname === '/v1/libraries') return new Response(JSON.stringify([{ uuid: 'library-a', name: 'Library A', index: 0 }]), { status: 200 });
      if (pathname === '/v1/playlist/playlist-live') return new Response(JSON.stringify({ id: playlist, items: [{ id: playlistItem, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-live' }, is_hidden: false, is_pco: false }] }), { status: 200 });
      if (pathname === '/v1/presentation/active') return new Response(JSON.stringify(presentation), { status: 200 });
      return responseFor(pathname);
    };
    await mountApp(async () => ({ state: 'granted' } as PermissionStatus), responder);
    await vi.waitFor(() => expect(container?.querySelector('.sidebar-collection-item.active')?.textContent).toBe('Live Playlist'));
    await vi.waitFor(() => expect(container?.querySelector('[data-context-key*="item-live"] .presentation-heading strong')?.textContent).toBe('Live Presentation'));
    expect(container?.querySelector<HTMLButtonElement>('.top-follow-button')?.disabled).toBe(true);
  });

  it('does not block the configured session when permission query rejects', async () => {
    const requests = await mountApp(async () => { throw new Error('permission query is unavailable'); });
    expect(requests).toEqual(expect.arrayContaining(canonicalUrls));
  });

  it('does not leave the configured session blank while permission query is pending', async () => {
    const requests = await mountApp(() => new Promise<PermissionStatus>(() => undefined));
    expect(requests).toEqual(expect.arrayContaining(canonicalUrls));
  });

  it('returns from manual browsing to the canonical active presentation when follow is restored', async () => {
    const item = (uuid: string, name: string, index: number, presentationUuid: string) => ({
      id: { uuid, name, index }, type: 'presentation', presentation_info: { presentation_uuid: presentationUuid }, is_hidden: false, is_pco: false,
    });
    const presentation = (name: string) => ({ presentation: { groups: [{ name: 'Group', color: null, slides: [{ text: name, notes: '', label: '' }] }] } });
    const responder = (pathname: string) => {
      if (pathname === '/v1/playlist/active') return new Response(JSON.stringify({ presentation: { playlist: { uuid: 'playlist-a', name: 'Playlist A', index: 0 }, item: { uuid: 'item-a', name: 'A', index: 0 } }, announcements: { playlist: null, item: null } }), { status: 200 });
      if (pathname === '/v1/playlists') return new Response(JSON.stringify([{ id: { uuid: 'playlist-a', name: 'Playlist A', index: 0 }, type: 'playlist' }]), { status: 200 });
      if (pathname === '/v1/playlist/playlist-a') return new Response(JSON.stringify({ id: { uuid: 'playlist-a', name: 'Playlist A', index: 0 }, items: [item('item-a', 'A', 0, 'presentation-a'), item('item-b', 'B', 1, 'presentation-b')] }), { status: 200 });
      if (pathname === '/v1/presentation/active') return new Response(JSON.stringify({ presentation: { ...presentation('A').presentation, id: { uuid: 'presentation-a', name: 'A', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/presentation/presentation-b') return new Response(JSON.stringify(presentation('B')), { status: 200 });
      return responseFor(pathname);
    };
    await mountApp(async () => ({ state: 'granted' } as PermissionStatus), responder);
    await vi.waitFor(() => expect(container?.querySelector('[data-context-key*="item-a"] .presentation-heading strong')?.textContent).toBe('A'));
    await act(async () => container?.querySelector<HTMLButtonElement>('.sidebar-item-button:nth-of-type(2)')?.click());
    await vi.waitFor(() => expect(container?.querySelector('[data-context-key*="item-b"] .presentation-heading strong')?.textContent).toBe('B'));
    expect(container?.querySelectorAll('.presentation-block')).toHaveLength(2);
    await act(async () => container?.querySelector<HTMLButtonElement>('.top-follow-button')?.click());
    await vi.waitFor(() => expect(container?.querySelector('[data-context-key*="item-a"] .slide-card.active')).not.toBeNull(), { timeout: 4_000 });
  });

  it('adopts a late active playlist while following instead of staying on the first playlist', async () => {
    const playlists = [
      { id: { uuid: 'playlist-other', name: 'Other Playlist', index: 0 }, type: 'playlist' },
      { id: { uuid: 'playlist-active', name: 'Active Playlist', index: 1 }, type: 'playlist' },
    ];
    const item = { id: { uuid: 'item-active', name: 'Active Item', index: 0 }, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-active' }, is_hidden: false, is_pco: false };
    const presentation = { presentation: { groups: [{ name: 'Group', color: null, slides: [{ text: 'Active slide', notes: '', label: '' }] }] } };
    const responder = async (pathname: string) => {
      if (pathname === '/v1/playlists') return new Response(JSON.stringify(playlists), { status: 200 });
      if (pathname === '/v1/playlist/active') {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return new Response(JSON.stringify({ presentation: { playlist: playlists[1].id, item: item.id }, announcements: { playlist: null, item: null } }), { status: 200 });
      }
      if (pathname === '/v1/presentation/slide_index') return new Response(JSON.stringify({ presentation_index: { index: 0, presentation_id: { uuid: 'presentation-active', name: 'Active Presentation', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/playlist/playlist-active') return new Response(JSON.stringify({ id: playlists[1].id, items: [item] }), { status: 200 });
      if (pathname === '/v1/presentation/active') return new Response(JSON.stringify(presentation), { status: 200 });
      return responseFor(pathname);
    };
    await mountApp(async () => ({ state: 'granted' } as PermissionStatus), responder);
    await vi.waitFor(() => expect(container?.querySelector('.sidebar-collection-item.active')?.textContent).toBe('Active Playlist'));
    await vi.waitFor(() => expect(container?.querySelector('.presentation-heading strong')?.textContent).toBe('Active Item'));
  });

  it('does not merge a focused playlist item with a different currently output presentation', async () => {
    const playlist = { uuid: 'playlist-active', name: 'Active Playlist', index: 0 };
    const focusedItem = { uuid: 'item-focused', name: 'Focused Item', index: 0 };
    const responder = (pathname: string) => {
      if (pathname === '/v1/playlists') return new Response(JSON.stringify([{ id: playlist, type: 'playlist' }]), { status: 200 });
      if (pathname === '/v1/playlist/active') return new Response(JSON.stringify({ presentation: { playlist, item: focusedItem }, announcements: { playlist: null, item: null } }), { status: 200 });
      if (pathname === '/v1/presentation/slide_index') return new Response(JSON.stringify({ presentation_index: { index: 0, presentation_id: { uuid: 'presentation-live', name: 'Live Presentation', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/playlist/playlist-active') return new Response(JSON.stringify({ id: playlist, items: [{ id: focusedItem, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-focused' }, is_hidden: false, is_pco: false }] }), { status: 200 });
      if (pathname === '/v1/presentation/active') return new Response(JSON.stringify({ presentation: { id: { uuid: 'presentation-live', name: 'Live Presentation', index: 0 }, groups: [{ name: 'Live Group', color: null, slides: [{ text: 'Live output', notes: '', label: '' }] }] } }), { status: 200 });
      return responseFor(pathname);
    };
    await mountApp(async () => ({ state: 'granted' } as PermissionStatus), responder);
    await vi.waitFor(() => expect(container?.querySelector('[data-context-key="active:presentation-live"] .presentation-heading strong')?.textContent).toBe('Live Presentation'));
    await vi.waitFor(() => expect(container?.querySelector('[data-context-key="active:presentation-live"] .slide-card.active')).not.toBeNull(), { timeout: 4_000 });
    expect(container?.querySelector('[data-context-key="active:presentation-live"] .slide-card')?.getAttribute('data-context-key')).toBe('active:presentation-live');
    const focusedBlock = container?.querySelector(`[data-context-key*="${focusedItem.uuid}"]`);
    expect(focusedBlock).not.toBeNull();
    expect(focusedBlock?.querySelector('.slide-card.active')).toBeNull();
  });

  it('lets inactive playlist presentations trigger safely without marking them live while browsing', async () => {
    const playlistId = { uuid: 'playlist-a', name: 'Playlist A', index: 0 };
    let livePresentation = 'presentation-a';
    let liveItem = { uuid: 'item-a', name: 'Presentation A', index: 0 };
    let liveIndex = 0;
    const item = (uuid: string, name: string, index: number, presentationUuid: string, arrangement_name?: string) => ({
      id: { uuid, name, index }, type: 'presentation', presentation_info: { presentation_uuid: presentationUuid, ...(arrangement_name ? { arrangement_name } : {}) }, is_hidden: false, is_pco: false,
    });
    const presentation = (name: string) => ({ groups: [{ name: 'Group', color: null, slides: [{ text: `${name} slide 1`, notes: '', label: '1' }, { text: `${name} slide 2`, notes: '', label: '2' }] }], has_timeline: false, destination: 'presentation' });
    const responder = (pathname: string) => {
      if (pathname === '/v1/presentation/slide_index') return new Response(JSON.stringify({ presentation_index: { index: liveIndex, presentation_id: { uuid: livePresentation, name: livePresentation === 'presentation-a' ? 'Presentation A' : 'Shared Presentation', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/playlist/active') return new Response(JSON.stringify({ presentation: { playlist: playlistId, item: liveItem }, announcements: { playlist: null, item: null } }), { status: 200 });
      if (pathname === '/v1/playlists') return new Response(JSON.stringify([{ id: playlistId, type: 'playlist', playlists: [] }]), { status: 200 });
      if (pathname === '/v1/playlist/playlist-a') return new Response(JSON.stringify({ id: playlistId, items: [item('item-a', 'Presentation A', 0, 'presentation-a'), item('item-b', 'Presentation B', 1, 'presentation-shared', 'Full'), item('item-c', 'Presentation C', 2, 'presentation-shared', 'Chorus Only')] }), { status: 200 });
      if (pathname === '/v1/playlist/playlist-a/1/trigger') { livePresentation = 'presentation-shared'; liveItem = { uuid: 'item-b', name: 'Presentation B', index: 1 }; liveIndex = 0; return new Response(null, { status: 204 }); }
      if (pathname === '/v1/presentation/active/0/trigger') { liveIndex = 0; return new Response(null, { status: 204 }); }
      if (pathname === '/v1/presentation/active') return new Response(JSON.stringify({ presentation: { ...presentation(livePresentation === 'presentation-a' ? 'Presentation A' : 'Shared Presentation'), id: { uuid: livePresentation, name: livePresentation, index: 0 } } }), { status: 200 });
      if (pathname === '/v1/presentation/presentation-shared') return new Response(JSON.stringify(presentation('Shared Presentation')), { status: 200 });
      return responseFor(pathname);
    };
    const requests = await mountApp(async () => ({ state: 'granted' } as PermissionStatus), responder);
    await vi.waitFor(() => expect(container?.querySelectorAll('.sidebar-item-button')).toHaveLength(3));
    const items = container?.querySelectorAll<HTMLButtonElement>('.sidebar-item-button');
    await act(async () => items?.[1].click());
    const blockB = '[data-context-key*="item-b:1:presentation-shared:Full"]';
    await vi.waitFor(() => expect(container?.querySelector(`${blockB} .presentation-heading strong`)?.textContent).toBe('Presentation B'));
    expect(container?.textContent).not.toContain('활성화 필요');
    await vi.waitFor(() => expect(container?.querySelectorAll('.presentation-block')).toHaveLength(3));
    expect(container?.querySelector(`${blockB} .presentation-heading small`)?.textContent).toContain('Full');
    expect(container?.querySelector(`${blockB} .presentation-heading small`)?.textContent).toContain('기본 cue 기준');
    expect(container?.querySelector(`${blockB} .slide-card.active`)).toBeNull();
    expect(container?.querySelector<HTMLButtonElement>(`${blockB} .slide-card`)?.disabled).toBe(false);
    expect(container?.querySelector<HTMLImageElement>(`${blockB} .slide-card img`)?.src).toContain('/v1/presentation/presentation-shared/thumbnail/0');
    expect(container?.querySelector(`${blockB} .slide-card`)?.getAttribute('data-context-key')).toContain('item-b:1:presentation-shared:Full');
    await act(async () => container?.querySelector<HTMLButtonElement>(`${blockB} .slide-card`)?.click());
    await vi.waitFor(() => expect(requests).toContain(`${apiOrigin}/v1/playlist/playlist-a/1/trigger`));
    await vi.waitFor(() => expect(requests).toContain(`${apiOrigin}/v1/presentation/active/0/trigger`));
    expect(requests).not.toContain(`${apiOrigin}/v1/playlist/active/presentation/0/trigger`);
    expect(container?.querySelectorAll('.presentation-block')).toHaveLength(3);

    await act(async () => container?.querySelectorAll<HTMLButtonElement>('.sidebar-item-button')[2].click());
    const blockC = '[data-context-key*="item-c:2:presentation-shared:Chorus Only"]';
    await vi.waitFor(() => expect(container?.querySelector(`${blockC} .presentation-heading strong`)?.textContent).toBe('Presentation C'));
    await vi.waitFor(() => expect(container?.querySelectorAll('.slide-card')).toHaveLength(6));
    expect(container?.querySelector(`${blockC} .slide-card.active`)).toBeNull();
    expect(container?.querySelector(`${blockC} .slide-card`)?.getAttribute('data-context-key')).toContain('item-c:2:presentation-shared:Chorus Only');
    await act(async () => container?.querySelector<HTMLButtonElement>('.top-follow-button')?.click());
    await vi.waitFor(() => expect(container?.querySelector('[data-context-key*="item-b"] .slide-card.active')).not.toBeNull(), { timeout: 4_000 });
  });

  it('renders every playlist presentation alongside non-presentation items and preserves block DOM on slide updates', async () => {
    let currentIndex = 0;
    const playlistId = { uuid: 'playlist-a', name: 'Playlist A', index: 0 };
    const item = (uuid: string, name: string, index: number, type: string, presentationUuid?: string) => ({
      id: { uuid, name, index }, type, ...(presentationUuid ? { presentation_info: { presentation_uuid: presentationUuid } } : {}), is_hidden: false, is_pco: false,
    });
    const items = [item('item-a', 'Presentation A', 0, 'presentation', 'presentation-a'), item('item-media', 'Background video', 1, 'media'), item('item-b', 'Presentation B', 2, 'presentation', 'presentation-b'), item('item-c', 'Presentation C', 3, 'presentation', 'presentation-c')];
    const presentation = (name: string) => ({ groups: [{ name: 'Group', color: null, slides: [{ text: `${name} 1`, notes: '', label: '1' }, { text: `${name} 2`, notes: '', label: '2' }] }] });
    const responder = (pathname: string) => {
      if (pathname === '/v1/presentation/slide_index') return new Response(JSON.stringify({ presentation_index: { index: currentIndex, presentation_id: { uuid: 'presentation-a', name: 'Presentation A', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/playlist/active') return new Response(JSON.stringify({ presentation: { playlist: playlistId, item: items[0].id }, announcements: { playlist: null, item: null } }), { status: 200 });
      if (pathname === '/v1/playlists') return new Response(JSON.stringify([{ id: playlistId, type: 'playlist' }]), { status: 200 });
      if (pathname === '/v1/playlist/playlist-a') return new Response(JSON.stringify({ id: playlistId, items }), { status: 200 });
      if (pathname === '/v1/presentation/active') return new Response(JSON.stringify({ presentation: { ...presentation('Presentation A'), id: { uuid: 'presentation-a', name: 'Presentation A', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/presentation/presentation-a') return new Response(JSON.stringify(presentation('Presentation A')), { status: 200 });
      if (pathname === '/v1/presentation/presentation-b') return new Response(JSON.stringify(presentation('Presentation B')), { status: 200 });
      if (pathname === '/v1/presentation/presentation-c') return new Response(JSON.stringify(presentation('Presentation C')), { status: 200 });
      return responseFor(pathname);
    };
    await mountApp(async () => ({ state: 'granted' } as PermissionStatus), responder);
    await vi.waitFor(() => expect(container?.querySelectorAll('.presentation-block')).toHaveLength(3));
    await vi.waitFor(() => expect(container?.querySelectorAll('.slide-card')).toHaveLength(6));
    expect(container?.querySelectorAll('.playlist-item-block')).toHaveLength(1);
    await vi.waitFor(() => expect(container?.querySelector('[data-context-key*="item-a"] .slide-card.active')).not.toBeNull(), { timeout: 4_000 });
    const blockA = container?.querySelector('[data-context-key*="item-a"]');
    expect(container?.querySelector('[data-context-key*="item-b"]')).not.toBeNull();
    expect(container?.querySelector('[data-context-key*="item-c"]')).not.toBeNull();

    currentIndex = 1;
    await vi.waitFor(() => expect(container?.querySelector('[data-context-key*="item-a"] .slide-card.active')?.getAttribute('data-slide-index')).toBe('1'), { timeout: 2_000 });
    expect(container?.querySelector('[data-context-key*="item-a"]')).toBe(blockA);
    expect(container?.querySelectorAll('.presentation-block')).toHaveLength(3);
  });

  it('keeps playlist blocks visible while an item changes from generic to active-arrangement data', async () => {
    let activePresentationId = 'presentation-a';
    let activeItemId = 'item-a';
    const playlistId = { uuid: 'playlist-a', name: 'Playlist A', index: 0 };
    const items = [
      { id: { uuid: 'item-a', name: 'Presentation A', index: 0 }, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-a' }, is_hidden: false, is_pco: false },
      { id: { uuid: 'item-b', name: 'Presentation B', index: 1 }, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-b' }, is_hidden: false, is_pco: false },
    ];
    const presentation = (name: string) => ({ groups: [{ name: 'Group', color: null, slides: [{ text: `${name} slide`, notes: '', label: '1' }] }] });
    const responder = (pathname: string) => {
      if (pathname === '/v1/presentation/slide_index') return new Response(JSON.stringify({ presentation_index: { index: 0, presentation_id: { uuid: activePresentationId, name: activePresentationId === 'presentation-a' ? 'Presentation A' : 'Presentation B', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/playlist/active') return new Response(JSON.stringify({ presentation: { playlist: playlistId, item: { uuid: activeItemId, name: activeItemId === 'item-a' ? 'Presentation A' : 'Presentation B', index: activeItemId === 'item-a' ? 0 : 1 } }, announcements: { playlist: null, item: null } }), { status: 200 });
      if (pathname === '/v1/playlists') return new Response(JSON.stringify([{ id: playlistId, type: 'playlist' }]), { status: 200 });
      if (pathname === '/v1/playlist/playlist-a') return new Response(JSON.stringify({ id: playlistId, items }), { status: 200 });
      if (pathname === '/v1/presentation/active') return new Response(JSON.stringify({ presentation: { ...presentation(activePresentationId === 'presentation-a' ? 'Presentation A' : 'Presentation B'), id: { uuid: activePresentationId, name: activePresentationId, index: 0 } } }), { status: 200 });
      if (pathname === '/v1/presentation/presentation-a') return new Response(JSON.stringify(presentation('Presentation A')), { status: 200 });
      if (pathname === '/v1/presentation/presentation-b') return new Response(JSON.stringify(presentation('Presentation B')), { status: 200 });
      return responseFor(pathname);
    };
    await mountApp(async () => ({ state: 'granted' } as PermissionStatus), responder);
    await vi.waitFor(() => expect(container?.querySelectorAll('.slide-card')).toHaveLength(2));
    const blockB = container?.querySelector('[data-context-key*="item-b"]');
    activePresentationId = 'presentation-b';
    activeItemId = 'item-b';
    await vi.waitFor(() => expect(container?.querySelector('[data-context-key*="item-b"] .slide-card.active')).not.toBeNull(), { timeout: 2_000 });
    expect(container?.querySelector('[data-context-key*="item-a"]')).not.toBeNull();
    expect(container?.querySelector('[data-context-key*="item-b"]')).toBe(blockB);
    expect(container?.querySelectorAll('.slide-card')).toHaveLength(2);
  });

  it('handles Controller keyboard shortcuts without focus and ignores interactive targets', async () => {
    const requests = await mountApp(async () => ({ state: 'granted' } as PermissionStatus));
    const commandCount = () => requests.filter((url) => url.endsWith('/v1/trigger/next') || url.endsWith('/v1/trigger/previous')).length;
    const nextEvent = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    const previousEvent = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    nextEvent();
    await vi.waitFor(() => expect(commandCount()).toBe(1));
    previousEvent();
    await vi.waitFor(() => expect(commandCount()).toBe(2));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(commandCount()).toBe(3));

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', repeat: true, bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(commandCount()).toBe(3);
    const input = document.createElement('input'); document.body.append(input);
    const select = document.createElement('select'); document.body.append(select);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(commandCount()).toBe(3);
    input.remove(); select.remove();

    await act(async () => container?.querySelector<HTMLButtonElement>('.top-nav button:last-of-type')?.click());
    expect(container?.querySelector('[role="dialog"]')).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(commandCount()).toBe(3);
    await act(async () => container?.querySelector<HTMLButtonElement>('[role="dialog"] .icon-button')?.click());

    container?.querySelector<HTMLButtonElement>('.sidebar-collection-item')?.focus();
    nextEvent();
    await vi.waitFor(() => expect(commandCount()).toBe(4));
  });

  it('does not install Controller global shortcuts on Remote', async () => {
    const requests = await mountApp(async () => ({ state: 'granted' } as PermissionStatus));
    const originalPathname = window.location.pathname;
    window.history.pushState({}, '', '/remote');
    try {
      await act(async () => appRoot?.render(<QueryClientProvider client={queryClient!}><App /></QueryClientProvider>));
      await vi.waitFor(() => expect(container?.querySelector('.remote-app')).not.toBeNull());
      const triggerRequestsBefore = requests.filter((url) => url.endsWith('/v1/trigger/next') || url.endsWith('/v1/trigger/previous')).length;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(requests.filter((url) => url.endsWith('/v1/trigger/next') || url.endsWith('/v1/trigger/previous')).length).toBe(triggerRequestsBefore);
    } finally {
      window.history.replaceState({}, '', originalPathname);
    }
  });

  it('renders a directly triggered Library presentation in Controller and Remote without playlist identity', async () => {
    const responder = (pathname: string) => {
      if (pathname === '/v1/presentation/slide_index') return new Response(JSON.stringify({ presentation_index: { index: 0, presentation_id: { uuid: 'presentation-a', name: 'Library A', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/presentation/active') return new Response(JSON.stringify({ presentation: { id: { uuid: 'presentation-a', name: 'Library A', index: 0 }, groups: [{ name: 'Group A', color: null, slides: [{ text: 'Live Library cue', notes: '', label: '' }] }] } }), { status: 200 });
      return responseFor(pathname);
    };
    await mountApp(async () => ({ state: 'granted' } as PermissionStatus), responder);
    await vi.waitFor(() => expect(container?.querySelector('.presentation-heading strong')?.textContent).toBe('Library A'));
    await vi.waitFor(() => expect(container?.querySelector('.slide-card.active')?.textContent).toContain('1'));
    const originalPathname = window.location.pathname;
    window.history.pushState({}, '', '/remote');
    try {
      await act(async () => appRoot?.render(<QueryClientProvider client={queryClient!}><App /></QueryClientProvider>));
      await vi.waitFor(() => expect(container?.querySelector('.remote-status')?.textContent).toContain('연결됨'));
      expect(container?.querySelector('.remote-status')?.className).toContain('connection-connected');
      await vi.waitFor(() => expect(container?.querySelector('.remote-slide')?.textContent).toContain('Current'));
      await vi.waitFor(() => expect(container?.querySelector('.remote-group-strip button')?.textContent).toBe('Group A'));
    } finally {
      window.history.replaceState({}, '', originalPathname);
    }
  });

  it('does not promote a stale same-UUID active arrangement into a live cue target', async () => {
    const playlist = { uuid: 'playlist-a', name: 'Playlist A', index: 0 };
    const itemA = { uuid: 'item-a', name: 'Full item', index: 0 };
    const itemB = { uuid: 'item-b', name: 'Chorus item', index: 1 };
    let phase: 'A' | 'B' = 'A';
    let phaseBActiveReads = 0;
    const calls: string[] = [];
    const slides = (label: string) => [{ text: `${label} one`, notes: '', label: '1' }, { text: `${label} two`, notes: '', label: '2' }];
    const activeResponse = (label: string) => ({ presentation: { id: { uuid: 'presentation-shared', name: 'Shared', index: 0 }, groups: [{ name: label, color: null, slides: slides(label) }] } });
    const responder = (pathname: string) => {
      if (pathname === '/v1/presentation/slide_index') return new Response(JSON.stringify({ presentation_index: { index: phase === 'A' ? 0 : 0, presentation_id: { uuid: 'presentation-shared', name: 'Shared', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/playlist/active') return new Response(JSON.stringify({ presentation: { playlist, item: phase === 'A' ? itemA : itemB }, announcements: { playlist: null, item: null } }), { status: 200 });
      if (pathname === '/v1/playlists') return new Response(JSON.stringify([{ id: playlist, type: 'playlist' }]), { status: 200 });
      if (pathname === '/v1/playlist/playlist-a') return new Response(JSON.stringify({ id: playlist, items: [
        { id: itemA, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-shared', arrangement_name: 'Full' }, is_hidden: false, is_pco: false },
        { id: itemB, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-shared', arrangement_name: 'Chorus Only' }, is_hidden: false, is_pco: false },
      ] }), { status: 200 });
      if (pathname === '/v1/presentation/presentation-shared') return new Response(JSON.stringify({ groups: [{ name: 'Generic', color: null, slides: slides('Generic') }] }), { status: 200 });
      if (pathname === '/v1/presentation/active') {
        if (phase === 'B') {
          phaseBActiveReads += 1;
          calls.push(`active:${phaseBActiveReads}`);
          return new Response(JSON.stringify(activeResponse(phaseBActiveReads <= 3 ? 'Full' : 'Chorus Only')), { status: 200 });
        }
        return new Response(JSON.stringify(activeResponse('Full')), { status: 200 });
      }
      if (pathname === '/v1/presentation/active/1/trigger') { calls.push(pathname); return new Response(null, { status: 204 }); }
      return responseFor(pathname);
    };
    await mountApp(async () => ({ state: 'granted' } as PermissionStatus), (pathname) => responder(pathname));
    await vi.waitFor(() => expect(container?.querySelectorAll('.presentation-block')).toHaveLength(2));

    const blockA = '[data-context-key*="item-a:0:presentation-shared:Full"]';
    await act(async () => { await queryClient?.invalidateQueries({ queryKey: ['propresenter-presentation-cues'] }); });
    await vi.waitFor(() => expect(container?.querySelector<HTMLButtonElement>(`${blockA} .slide-card`)?.disabled).toBe(false), { timeout: 3_000 });

    phase = 'B';
    await act(async () => { await queryClient?.refetchQueries({ queryKey: ['propresenter-session', apiOrigin], type: 'active' }); });
    const blockB = '[data-context-key*="item-b:1:presentation-shared:Chorus Only"]';
    await vi.waitFor(() => expect(phaseBActiveReads).toBeGreaterThanOrEqual(1), { timeout: 2_000 });
    await vi.waitFor(() => expect(container?.querySelector<HTMLButtonElement>(`${blockB} .slide-card`)?.disabled).toBe(true), { timeout: 2_000 });
    const refreshB = async (expectedReads: number) => {
      const before = phaseBActiveReads;
      await act(async () => { await queryClient?.invalidateQueries({ queryKey: ['propresenter-presentation-cues'] }); });
      await vi.waitFor(() => expect(phaseBActiveReads).toBeGreaterThan(before), { timeout: 2_000 });
      expect(phaseBActiveReads).toBeGreaterThanOrEqual(expectedReads);
    };
    await refreshB(2);
    await refreshB(3);
    expect(container?.querySelector<HTMLButtonElement>(`${blockB} .slide-card`)?.disabled).toBe(true);
    const staleTriggerCount = calls.filter((path) => path === '/v1/presentation/active/1/trigger').length;
    await act(async () => container?.querySelector<HTMLButtonElement>(`${blockB} .slide-card[data-slide-index="1"]`)?.click());
    expect(calls.filter((path) => path === '/v1/presentation/active/1/trigger').length).toBe(staleTriggerCount);

    await refreshB(4);
    expect(container?.querySelector<HTMLButtonElement>(`${blockB} .slide-card`)?.disabled).toBe(true);
    await refreshB(5);
    await vi.waitFor(() => expect(container?.querySelector<HTMLButtonElement>(`${blockB} .slide-card[data-slide-index="1"]`)?.disabled).toBe(false), { timeout: 4_000 });
    await act(async () => container?.querySelector<HTMLButtonElement>(`${blockB} .slide-card[data-slide-index="1"]`)?.click());
    await vi.waitFor(() => expect(calls.filter((path) => path === '/v1/presentation/active/1/trigger')).toHaveLength(1), { timeout: 4_000 });
  });

  it('triggers a Remote group from a verified active snapshot', async () => {
    const playlist = { uuid: 'playlist-b', name: 'Playlist B', index: 0 };
    const item = { uuid: 'item-b', name: 'Presentation B', index: 0 };
    const active = { presentation: { id: { uuid: 'presentation-b', name: 'B', index: 0 }, groups: [{ name: 'B group', color: null, slides: [{ text: 'B one', notes: '', label: '1' }] }] } };
    const calls: string[] = [];
    const responder = (pathname: string) => {
      calls.push(pathname);
      if (pathname === '/v1/presentation/slide_index') return new Response(JSON.stringify({ presentation_index: { index: 0, presentation_id: { uuid: 'presentation-b', name: 'B', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/playlist/active') return new Response(JSON.stringify({ presentation: { playlist, item }, announcements: { playlist: null, item: null } }), { status: 200 });
      if (pathname === '/v1/playlists') return new Response(JSON.stringify([{ id: playlist, type: 'playlist' }]), { status: 200 });
      if (pathname === '/v1/libraries') return new Response('[]', { status: 200 });
      if (pathname === '/v1/playlist/playlist-b') return new Response(JSON.stringify({ id: playlist, items: [{ id: item, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-b', arrangement_name: 'Full' }, is_hidden: false, is_pco: false }] }), { status: 200 });
      if (pathname === '/v1/presentation/active') return new Response(JSON.stringify(active), { status: 200 });
      if (pathname === '/v1/presentation/active/group/0/trigger') return new Response(null, { status: 204 });
      return responseFor(pathname);
    };
    await mountApp(async () => ({ state: 'granted' } as PermissionStatus), responder);
    const originalPathname = window.location.pathname;
    window.history.pushState({}, '', '/remote');
    try {
      await act(async () => appRoot?.render(<QueryClientProvider client={queryClient!}><App /></QueryClientProvider>));
      await vi.waitFor(() => expect(container?.querySelector('.remote-group-strip button')).not.toBeNull(), { timeout: 2_000 });
      const group = () => container?.querySelector<HTMLButtonElement>('.remote-group-strip button');
      await act(async () => { await queryClient?.invalidateQueries({ queryKey: ['propresenter-active-presentation-cues'] }); });
      await act(async () => { await queryClient?.invalidateQueries({ queryKey: ['propresenter-active-presentation-cues'] }); });
      await vi.waitFor(() => expect(group()?.disabled).toBe(false), { timeout: 4_000 });
      await act(async () => group()?.click());
      await vi.waitFor(() => expect(calls.filter((path) => path === '/v1/presentation/active/group/0/trigger')).toHaveLength(1), { timeout: 4_000 });
    } finally {
      window.history.replaceState({}, '', originalPathname);
    }
  });

  it('keeps Remote groups disabled through repeated stale same-UUID arrangements', async () => {
    const playlist = { uuid: 'playlist-p', name: 'Playlist P', index: 0 };
    const itemA = { uuid: 'item-a', name: 'Full', index: 0 };
    const itemB = { uuid: 'item-b', name: 'Chorus Only', index: 1 };
    let phase: 'A' | 'B' = 'A';
    let bActiveReads = 0;
    const calls: string[] = [];
    const slides = (label: string) => [{ text: `${label} one`, notes: '', label: '1' }, { text: `${label} two`, notes: '', label: '2' }];
    const activeResponse = (label: string) => ({ presentation: { id: { uuid: 'presentation-shared', name: 'Shared', index: 0 }, groups: [{ name: `${label} group`, color: null, slides: slides(label) }] } });
    const responder = (pathname: string) => {
      calls.push(pathname);
      if (pathname === '/v1/presentation/slide_index') return new Response(JSON.stringify({ presentation_index: { index: 0, presentation_id: { uuid: 'presentation-shared', name: 'Shared', index: 0 } } }), { status: 200 });
      if (pathname === '/v1/playlist/active') return new Response(JSON.stringify({ presentation: { playlist, item: phase === 'A' ? itemA : itemB }, announcements: { playlist: null, item: null } }), { status: 200 });
      if (pathname === '/v1/playlists') return new Response(JSON.stringify([{ id: playlist, type: 'playlist' }]), { status: 200 });
      if (pathname === '/v1/libraries') return new Response('[]', { status: 200 });
      if (pathname === '/v1/playlist/playlist-p') return new Response(JSON.stringify({ id: playlist, items: [
        { id: itemA, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-shared', arrangement_name: 'Full' }, is_hidden: false, is_pco: false },
        { id: itemB, type: 'presentation', presentation_info: { presentation_uuid: 'presentation-shared', arrangement_name: 'Chorus Only' }, is_hidden: false, is_pco: false },
      ] }), { status: 200 });
      if (pathname === '/v1/presentation/active') {
        if (phase === 'A') return new Response(JSON.stringify(activeResponse('Full')), { status: 200 });
        bActiveReads += 1;
        return new Response(JSON.stringify(activeResponse(bActiveReads <= 3 ? 'Full' : 'Chorus Only')), { status: 200 });
      }
      if (pathname === '/v1/presentation/active/group/0/trigger') return new Response(null, { status: 204 });
      return responseFor(pathname);
    };
    await mountApp(async () => ({ state: 'granted' } as PermissionStatus), responder);
    const originalPathname = window.location.pathname;
    window.history.pushState({}, '', '/remote');
    try {
      await act(async () => appRoot?.render(<QueryClientProvider client={queryClient!}><App /></QueryClientProvider>));
      await vi.waitFor(() => expect(container?.querySelector('.remote-group-strip button')?.textContent).toBe('Full group'));
      const group = () => container?.querySelector<HTMLButtonElement>('.remote-group-strip button');
      await act(async () => { await queryClient?.invalidateQueries({ queryKey: ['propresenter-active-presentation-cues'] }); });
      await vi.waitFor(() => expect(group()?.disabled).toBe(false), { timeout: 3_000 });

      phase = 'B';
      await act(async () => { await queryClient?.refetchQueries({ queryKey: ['propresenter-session', apiOrigin], type: 'active' }); });
      await vi.waitFor(() => expect(bActiveReads).toBeGreaterThanOrEqual(1), { timeout: 2_000 });
      const refreshB = async () => {
        const before = bActiveReads;
        await act(async () => { await queryClient?.invalidateQueries({ queryKey: ['propresenter-active-presentation-cues'] }); });
        await vi.waitFor(() => expect(bActiveReads).toBeGreaterThan(before), { timeout: 2_000 });
      };
      await refreshB();
      await refreshB();
      expect(bActiveReads).toBeGreaterThanOrEqual(3);
      expect(group()?.disabled).toBe(true);
      expect(group()?.textContent).toBe('Full group');
      await act(async () => group()?.click());
      expect(calls.filter((path) => path === '/v1/presentation/active/group/0/trigger')).toHaveLength(0);

      await refreshB();
      expect(group()?.disabled).toBe(true);
      await refreshB();
      await vi.waitFor(() => expect(group()?.textContent).toBe('Chorus Only group'), { timeout: 3_000 });
      await vi.waitFor(() => expect(group()?.disabled).toBe(false), { timeout: 3_000 });
      await act(async () => group()?.click());
      await vi.waitFor(() => expect(calls.filter((path) => path === '/v1/presentation/active/group/0/trigger')).toHaveLength(1), { timeout: 3_000 });
    } finally {
      window.history.replaceState({}, '', originalPathname);
    }
  });
});
