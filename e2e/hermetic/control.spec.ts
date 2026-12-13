import { test, expect } from '@playwright/test';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__test/reset')).ok()).toBeTruthy();
});

test('same-UUID activation uses actual arrangement cue and Remote group', async ({ page, request }) => {
  await page.goto('/');
  const b = page.locator('.presentation-block[data-context-key*="item-b:1:"]');
  const cue = b.locator('.slide-card[data-slide-index="2"]');
  await expect(cue).toBeEnabled();
  await cue.click();
  const read = async () => (await request.get('/__test/state')).json();
  await expect.poll(async () => (await read()).events.length).toBe(2);
  expect((await read()).events).toEqual([
    { path: '/v1/playlist/playlist-test/1/trigger', target: 'item-b' },
    { path: '/v1/presentation/active/1/trigger', target: 'item-b', cue: 1 },
  ]);
  await page.goto('/remote');
  const group = page.locator('.remote-group-strip button', { hasText: 'Chorus' });
  await expect(group).toBeEnabled({ timeout: 12_000 });
  await group.click();
  await expect.poll(async () => (await read()).cue).toBe(0);
  expect((await read()).events.at(-1)).toEqual({ path: '/v1/presentation/active/group/0/trigger', target: 'item-b', groupIndex: 0 });
});

test('stale playlist index cannot activate the inserted media', async ({ page, request }) => {
  await page.goto('/');
  const cue = page.locator('.presentation-block[data-context-key*="item-b:1:"] .slide-card[data-slide-index="2"]');
  await expect(cue).toBeEnabled();
  await request.post('/__test/move');
  await cue.click({ timeout: 1_000 });
  await expect(page.locator('.remote-command-error')).toContainText('재생목록 항목이 변경');
  const state = await (await request.get('/__test/state')).json();
  expect(state.events).toEqual([]);
  expect(state.current).toBe('item-a');
});
