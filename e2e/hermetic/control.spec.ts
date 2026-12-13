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


test('Controller and Remote reconcile two sequential transport commands', async ({ page, context, request }) => {
  await page.goto('/');
  await expect(page.locator('.top-live-badge')).toContainText('연결됨');
  const remote = await context.newPage();
  await remote.goto('/remote');
  await expect(remote.locator('.remote-status')).toContainText('연결됨');
  await remote.locator('.remote-control.next').click();
  await expect(page.locator('.control-app')).toHaveAttribute('data-slide-index', '1');
  await expect(remote.locator('.remote-app')).toHaveAttribute('data-slide-index', '1');
  await remote.locator('.remote-control.previous').click();
  await expect(page.locator('.control-app')).toHaveAttribute('data-slide-index', '0');
  await expect(remote.locator('.remote-app')).toHaveAttribute('data-slide-index', '0');
  const state = await (await request.get('/__test/state')).json();
  expect(state.events).toEqual([
    { path: '/v1/trigger/next', target: 'item-a' },
    { path: '/v1/trigger/previous', target: 'item-a' },
  ]);
});

test('unknown execution blocks the remote until explicit operator acknowledgement', async ({ page, request }) => {
  await page.goto('/remote');
  await expect(page.locator('.remote-status')).toContainText('연결됨');
  const next = page.locator('.remote-control.next');
  const previous = page.locator('.remote-control.previous');
  const read = async () => (await request.get('/__test/state')).json();
  expect((await request.post('/__test/fail-next-response')).ok()).toBeTruthy();
  await next.click();
  await expect(page.getByRole('alert')).toContainText('실행 여부 불명');
  await expect(next).toBeDisabled();
  await expect(previous).toBeDisabled();
  await expect(page.locator('.remote-app')).toHaveAttribute('data-slide-index', '1');
  expect((await read()).events).toEqual([{ path: '/v1/trigger/next', target: 'item-a' }]);
  await page.getByRole('button', { name: '현재 출력 확인 후 조작 재개' }).click();
  await expect(previous).toBeEnabled();
  await previous.click();
  await expect(page.locator('.remote-app')).toHaveAttribute('data-slide-index', '0');
  expect((await read()).events).toEqual([
    { path: '/v1/trigger/next', target: 'item-a' },
    { path: '/v1/trigger/previous', target: 'item-a' },
  ]);
});
