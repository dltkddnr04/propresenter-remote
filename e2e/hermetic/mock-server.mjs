import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';

const root = resolve('dist');
const id = (uuid, name, index = 0) => ({ uuid, name, index });
const playlist = id('playlist-test', 'Test playlist');
const presentation = id('presentation-x', 'Shared presentation');
const slide = (text) => ({ enabled: true, color: null, text, notes: '', label: text });
const full = [{ name: 'Verse', color: null, slides: [slide('Verse')] }, { name: 'Chorus', color: null, slides: [slide('Chorus one'), slide('Chorus two')] }];
const chorus = [full[1]];
const item = (uuid, name, index, arrangement_name) => ({ id: id(uuid, name, index), type: 'presentation', presentation_info: { presentation_uuid: presentation.uuid, arrangement_name }, is_hidden: false, is_pco: false });
let items, current, cue, stale, events, failNextResponse;
function reset() {
  items = [item('item-a', 'Full item', 0, 'Full'), item('item-b', 'Chorus item', 1, 'Chorus Only')];
  current = 'item-a'; cue = 0; stale = 0; events = []; failNextResponse = false;
}
reset();
const groups = () => current === 'item-a' ? full : chorus;
const active = (g) => ({ id: presentation, groups: g, has_timeline: false, destination: 'presentation' });
const layers = { video_input: false, media: false, slide: true, announcements: false, props: false, messages: false, audio: false };
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.txt': 'text/plain' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1:4175');
  const path = url.pathname;
  const json = (body) => { res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}); res.end(JSON.stringify(body)); };
  const empty = (status = 204) => { res.writeHead(status); res.end(); };
  try {
    if (path === '/__test/reset' && req.method === 'POST') { reset(); return json({ ok: true }); }
    if (path === '/__test/fail-next-response' && req.method === 'POST') { failNextResponse = true; return json({ ok: true }); }
    if (path === '/__test/move' && req.method === 'POST') {
      items = [items[0], { id: id('media-inserted', 'Inserted video', 1), type: 'media', is_hidden: false, is_pco: false }, item('item-b', 'Chorus item', 2, 'Chorus Only')];
      return json({ ok: true });
    }
    if (path === '/__test/state') return json({ current, cue, events, stale });
    if (path === '/v1/playlists') return json([{ id: playlist, type: 'playlist', playlists: [] }]);
    if (path === '/v1/libraries') return json([]);
    if (path === '/v1/playlist/playlist-test') return json({ id: playlist, items });
    if (path === '/v1/playlist/active') return json({ presentation: { playlist, item: items.find((v) => v.id.uuid === current)?.id ?? null }, announcements: { playlist: null, item: null } });
    if (path === '/v1/presentation/slide_index') return json({ presentation_index: { presentation_id: presentation, index: cue } });
    if (path === '/v1/status/layers') return json(layers);
    if (path === '/v1/status/slide') {
      const all = groups().flatMap((g) => g.slides);
      const entry = (s) => s ? { uuid: 'output-' + s.text, text: s.text, notes: s.notes } : null;
      return json({ current: entry(all[cue]), next: entry(all[cue + 1]) });
    }
    if (path === '/v1/presentation/presentation-x') return json(active(full));
    if (path === '/v1/presentation/active') {
      const staleRead = stale > 0;
      if (staleRead) stale--;
      return json({ presentation: active(staleRead ? full : groups()) });
    }
    let match = path.match(/^\/v1\/playlist\/playlist-test\/(\d+)\/trigger$/);
    if (match) {
      const selected = items.find((v) => v.id.index === Number(match[1]));
      events.push({ path, target: selected?.id.uuid ?? null });
      if (!selected || selected.type !== 'presentation') return empty(409);
      current = selected.id.uuid; cue = 0; stale = current === 'item-b' ? 3 : 0;
      return empty();
    }
    match = path.match(/^\/v1\/presentation\/active\/(\d+)\/trigger$/);
    if (match) {
      const next = Number(match[1]);
      events.push({ path, target: current, cue: next });
      if (next >= groups().flatMap((g) => g.slides).length) return empty(409);
      cue = next; return empty();
    }
    match = path.match(/^\/v1\/presentation\/active\/group\/(\d+)\/trigger$/);
    if (match) {
      const groupIndex = Number(match[1]);
      events.push({ path, target: current, groupIndex });
      if (!groups()[groupIndex]) return empty(409);
      cue = groups().slice(0, groupIndex).reduce((sum, g) => sum + g.slides.length, 0);
      return empty();
    }
    if (path === '/v1/trigger/next' || path === '/v1/trigger/previous') {
      events.push({ path, target: current });
      cue = Math.max(0, Math.min(groups().flatMap((g) => g.slides).length - 1, cue + (path.endsWith('next') ? 1 : -1)));
      if (failNextResponse) { failNextResponse = false; return empty(502); }
      return empty();
    }
    if (path.startsWith('/v1/')) return empty(404);
    const file = resolve(root, '.' + (path === '/' || path === '/remote' ? '/index.html' : path));
    if (!file.startsWith(root + sep)) return empty(404);
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream', 'Set-Cookie': 'propresenter-native=1; Path=/', 'Cache-Control': 'no-store' });
    res.end(data);
  } catch { empty(404); }
});
server.listen(4175, '127.0.0.1');
