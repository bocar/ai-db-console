import { expect, test, type Page } from '@playwright/test';

const allObjects = ['t_user', 't_order', 't_product'].map(name => ({ schema: 'zhstudy', name, kind: 'table' }));

async function openWorkspace(page: Page, searches: string[]) {
  await page.route('**/api/connections**', async route => {
    const url = new URL(route.request().url());
    const json = (value: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/api/connections') return json([{
      id: '11111111-1111-4111-8111-111111111111', targetId: 'target-a', revision: 'a'.repeat(64),
      name: '测试环境', engine: 'mysql', host: '127.0.0.1', port: 3306, database: 'zhstudy',
      user: 'reader', tls: false, aiEnabled: false, hasPassword: true,
    }]);
    if (url.pathname.endsWith('/schemas')) return json(['zhstudy']);
    if (url.pathname.endsWith('/objects')) {
      const search = url.searchParams.get('search') ?? '';
      searches.push(search);
      return json(allObjects.filter(item => item.name.includes(search)));
    }
    return json({});
  });
  await page.goto('/');
  await page.getByLabel('管理员密码').fill('ui-test-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: 't_user 表', exact: true }).waitFor();
}

test('keeps 250ms debounce for input and bypasses it when the query becomes empty', async ({ page }) => {
  const searches: string[] = [];
  await openWorkspace(page, searches);
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  const input = page.getByRole('searchbox', { name: '搜索对象' });

  await input.fill('t_');
  await page.clock.runFor(249);
  expect(searches).toEqual(['']);
  await page.clock.runFor(1);
  await expect.poll(() => searches).toEqual(['', 't_']);

  await input.fill('');
  await expect.poll(() => searches, { timeout: 1000 }).toEqual(['', 't_', '']);
});


test('communicates pending, slow loading and the latest stable result count', async ({ page }) => {
  const searches: string[] = [];
  await openWorkspace(page, searches);
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/connections/*/objects?*', async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('search') !== 'slow') return route.fallback();
    searches.push('slow');
    await pending;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(allObjects.slice(0, 1)) });
  });
  const input = page.getByRole('searchbox', { name: '搜索对象' });
  const list = page.getByRole('region', { name: '数据库对象列表' });

  await input.fill('slow');
  await expect(page.getByText('输入结束后自动筛选', { exact: true })).toBeVisible();
  await expect(list).toHaveAttribute('aria-busy', 'true');
  await page.clock.runFor(249);
  expect(searches).toEqual(['']);
  await page.clock.runFor(1);
  await expect.poll(() => searches).toEqual(['', 'slow']);
  await expect(page.getByText('输入结束后自动筛选', { exact: true })).toBeHidden();
  await expect(page.getByText('正在更新对象列表…', { exact: true })).toBeHidden();
  await page.clock.runFor(200);
  await expect(page.getByText('正在更新对象列表…', { exact: true })).toBeVisible();

  release();
  await expect(page.getByRole('status')).toHaveText('本次返回 1 项');
  await expect(list).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByText('正在更新对象列表…', { exact: true })).toBeHidden();
});


test('does not search intermediate IME text or submit while Enter confirms a candidate', async ({ page }) => {
  const searches: string[] = [];
  await openWorkspace(page, searches);
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  const input = page.getByRole('searchbox', { name: '搜索对象' });
  await input.focus();
  await input.dispatchEvent('compositionstart');
  await input.evaluate(element => {
    (element as HTMLInputElement).value = 'y';
    element.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'y', inputType: 'insertCompositionText' }));
  });
  await page.clock.runFor(500);
  expect(searches).toEqual(['']);

  const cdp = await page.context().newCDPSession(page);
  const candidateEnter = (type: 'keyDown' | 'keyUp') => ({ type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, isComposing: true });
  await cdp.send('Input.dispatchKeyEvent', candidateEnter('keyDown'));
  await cdp.send('Input.dispatchKeyEvent', candidateEnter('keyUp'));
  expect(searches).toEqual(['']);

  await input.evaluate(element => {
    (element as HTMLInputElement).value = '用户';
    element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '用户' }));
  });
  await page.clock.runFor(249);
  expect(searches).toEqual(['']);
  await page.clock.runFor(1);
  await expect.poll(() => searches).toEqual(['', '用户']);

  await page.keyboard.press('Enter');
  await expect.poll(() => searches).toEqual(['', '用户', '用户']);
});
