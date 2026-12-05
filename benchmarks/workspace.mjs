// Run only against a disposable Electron profile, with the bench schema selected.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + (process.env.CDP_PORT || 43871));
const page = browser.contexts()[0].pages()[0];
const samples = Number(process.env.SAMPLES ?? 200);
function stats(values) {
  values.sort((a,b) => a-b);
  return Object.fromEntries([50,95,99].map(p => ['p'+p, +values[Math.ceil(values.length*p/100)-1].toFixed(2)]));
}
try {
  const panel = page.locator('.work-page:visible');
  assert.equal(await panel.locator('.navigation-controls select').last().inputValue(), 'bench');
  const results = await page.evaluate(async count => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const current = () => [...document.querySelectorAll('.work-page')].find(el => el.offsetWidth);
    const ready = async () => {
      const start = performance.now();
      while (!current().querySelector('.monaco-editor') || !current().querySelector('.object-list button')) {
        if (performance.now() - start > 6000) throw Error('Workspace not ready');
        await frame();
      }
    };
    while (document.querySelectorAll('.sheet').length < 30) {
      document.querySelector('.add-tab').click();
      await frame();
      await ready();
    }
    const sheets = [...document.querySelectorAll('.sheet .title')];
    const tabs = [], list = [];
    for (let i=0; i<count+20; i++) {
      const start = performance.now();
      sheets[i%30].click();
      await frame();
      await ready();
      await frame();
      if (i>=20) tabs.push(performance.now()-start);
    }
    for (let i=0; i<count+20; i++) {
      const start=performance.now();
      current().querySelector('.search').requestSubmit();
      await Promise.resolve();
      while (current().querySelector('.object-list .empty')) {
        if (performance.now()-start>4000) throw Error('Object list timed out');
        await frame();
      }
      await frame();
      if (i>=20) list.push(performance.now()-start);
    }
    return { tabs,list,editors:document.querySelectorAll('.monaco-editor').length };
  },samples);
  console.log({tabs: stats(results.tabs), list:stats(results.list), editors:results.editors});
  assert.ok(results.editors<=3);
  await panel.locator('.view-lines').first().click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.insertText('SELECT u. FROM t_user u');
  await page.keyboard.press('Home');
  for (let i=0;i<9;i++) await page.keyboard.press('ArrowRight');
  const popup = panel.locator('.suggest-widget .monaco-list-row').first();
  const delays=[];
  await page.evaluate(() => {
    document.addEventListener('keydown',e => {
      if (e.code==='Space' && e.ctrlKey) window.suggestStart=performance.now();
    }, true);
  });
  for (let i=0;i<samples+20;i++) {
    await page.keyboard.press('Control+Space');
    const latency = await page.evaluate(async () => {
      const start = window.suggestStart;
      for (;;) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const row = [...document.querySelectorAll('.suggest-widget .monaco-list-row')].find(e =>
          e.textContent.includes('birth_month') && e.checkVisibility({opacityProperty:true,visibilityProperty:true}));
        if (row) {
          const r = row.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width/2, r.top + r.height/2);
          if (r.width && r.height && row.contains(hit)) return performance.now()-start;
        }
        if (performance.now()-start>3000) throw Error('No column suggestions');
      }
    });
    if (i>=20) delays.push(latency);
    await page.keyboard.press('Escape');
    await popup.waitFor({state:'hidden',timeout:1000});
  }
  console.log({completion:stats(delays), samples});
} finally { await browser.close(); }
