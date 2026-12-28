// Browser test for the phone line screens. Run: NODE_PATH=$(npm root -g) node tests/phone-line.test.js [width]
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const appPath = path.join(__dirname, '..', 'index.html');
const width = Number(process.argv[2] || 390);
const results = []; const check = (n, ok, x = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '  — ' + x : ''}`);
(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width, height: 844 } })).newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const voiceCalls = [];
  page.on('dialog', d => d.accept());
  await page.route('**/supabase.js', r => r.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(path.join(__dirname, 'fake-supabase.js'), 'utf8') }));
  await page.route('**/functions/v1/voice**', async r => {
    const u = new URL(r.request().url()), step = u.searchParams.get('step');
    voiceCalls.push({ step, body: r.request().postData(), auth: r.request().headers()['authorization'] });
    if (step === 'status') return r.fulfill({ contentType: 'application/json', body: '{"ready":true}' });
    if (step === 'call') return r.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
    if (step === 'audio') return r.fulfill({ contentType: 'audio/mpeg', body: 'ID3' });
    r.fulfill({ status: 400, body: '' });
  });
  await page.route('https://photon.komoot.io/**', r => r.abort());
  await page.addInitScript(() => { HTMLMediaElement.prototype.play = function(){ window.__played = (window.__played || 0) + 1; return Promise.resolve(); }; });
  await page.goto('file://' + appPath);
  // these checks cover the fallback for devices that can't call from the app (your cell rings first); tests/app-calling.test.js covers calling from the app
  await page.evaluate(() => { window.appCallingSupported = () => false; });
  const tap = async sel => { await page.locator(sel).locator('visible=true').first().click({ timeout: 8000 }); await page.waitForTimeout(150); };
  const nav = async r => { if (await page.locator('.thread-back').isVisible()) await tap('[data-action="close-thread"]'); if (await page.locator('.menu-btn').isVisible()) await tap('[data-action="toggle-menu"]'); await tap(`.nav-item[data-nav="${r}"]`); };
  const db = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__db)));

  await tap('[data-action="switch-auth"]');
  await page.fill('#auth-name', 'Yidel K'); await page.fill('#auth-email', 'o@x.com'); await page.fill('#auth-password', 'secret123');
  await tap('[data-action="do-signup"]');
  await page.evaluate(() => {
    const d = window.__db, t = m => new Date(Date.now() - m * 60000).toISOString();
    d.volunteers.push({ id: 'v1', name: 'Suri Friedman', phone: '845-555-0201', status: 'active', available_days: [] });
    d.calls.push(
      { id: 1, direction: 'in', phone: '8455550201', status: 'answered', line_name: 'Abraham Greenfeld', duration: 95, created_at: t(90) },
      { id: 2, direction: 'in', phone: '8455550301', status: 'voicemail', voicemail_sid: 'RE1', voicemail_seconds: 24, created_at: t(30) },
      { id: 3, direction: 'in', phone: '8455550401', status: 'missed', created_at: t(10) });
  });
  await page.evaluate(() => loadAll()); await page.waitForTimeout(400);

  check('the top bar shows who has the line', (await page.locator('.line-pill').textContent()).includes('Abraham'));
  check('the app checked that the line is connected', voiceCalls.some(c => c.step === 'status'));

  // calling out: first time asks for your own cell, then rings it
  await nav('volunteers');
  await tap('.list-card:has-text("Suri Friedman") [data-action="call-out"]');
  check('tapping a number opens the keypad with the number filled in', (await page.locator('.dial-display').inputValue()) === '(845) 555-0201');
  await tap('.dial-call');
  check('first call out asks for your cell', await page.locator('.modal h2', { hasText: 'Your phone' }).count() === 1);
  await page.fill('.modal [data-bind="phone"]', '845-555-9999');
  await tap('.modal [data-action="save-my-phone"]');
  const call = voiceCalls.find(c => c.step === 'call');
  check('the call goes to the phone function with the number and your login', call && JSON.parse(call.body).to === '8455550201' && /^Bearer token-/.test(call.auth), JSON.stringify(call));
  check('your cell is saved for next time', (await db()).profiles[0].phone === '+18455559999');

  // take the line
  await tap('[data-action="open-take-line"]');
  check('Take the line shows who has it now', await page.locator('.modal .private', { hasText: 'Abraham Greenfeld' }).count() === 1);
  await page.fill('.modal [data-bind="name"]', 'Yidel K');
  await tap('.modal [data-action="take-line"]');
  const s = (await db()).app_settings[0];
  check('taking the line saves the name and number', s.line_name === 'Yidel K' && s.line_phone === '+18455559999');
  check('the top bar shows the new name', (await page.locator('.line-pill').textContent()).includes('Yidel'));

  // the Calls page in the side menu: Calls, Voicemails, Contacts
  check('the menu has Calls right after Messages, counting the new voicemail', await page.evaluate(() => {
    const items = [...document.querySelectorAll('.drawer-nav .nav-item')].map(x => x.getAttribute('data-nav'));
    return items.indexOf('calls') === items.indexOf('messages') + 1;
  }) && (await page.locator('.nav-item[data-nav="calls"] .nav-count').first().textContent()) === '1');
  await nav('calls'); await tap('.tab[data-tab="calls"]');
  check('the Calls page shows who gets calls', await page.locator('.line-card', { hasText: 'Yidel K' }).count() === 1);
  check('calls are listed: answered, voicemail, missed', await page.locator('.conv-row', { hasText: 'answered by Abraham' }).count() === 1
    && await page.locator('.conv-row', { hasText: 'Voicemail · 0:24' }).count() === 1 && await page.locator('.conv-row', { hasText: 'Missed call' }).count() === 1);
  await tap('.tab[data-tab="voicemails"]');
  check('Voicemails tab lists only voicemails', await page.locator('.conv-row').count() === 1 && (await page.locator('.tab[data-tab="voicemails"] .count').textContent()) === '1');
  await tap('.conv-row:has-text("Voicemail") [data-action="play-vm"]');
  await page.waitForTimeout(300);
  check('playing a voicemail loads it with your login and marks it heard', voiceCalls.some(c => c.step === 'audio') && (await page.evaluate(() => window.__played)) === 1 && !!(await db()).calls.find(c => c.id === 2).heard_at);
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), tap('.conv-row:has-text("Voicemail") [data-action="download-vm"]')]);
  check('Download saves the voicemail as an audio file', /^Kvisa voicemail - .+\.mp3$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  check('the voicemail count goes away', await page.locator('.tab[data-tab="voicemails"] .count').count() === 0);
  await tap('.tab[data-tab="contacts"]');
  await page.fill('[data-live="callSearch"]', 'Suri');
  check('Contacts lists people with a call button', await page.locator('.conv-row', { hasText: 'Suri Friedman' }).locator('[data-action="call-out"]').count() === 1);
  await tap('.tab[data-tab="keypad"]');
  await page.fill('.dial-display', '');
  for (const k of '845555020') await tap(`.dial-key[data-key="${k}"]`);
  check('the call button waits for a full number', await page.locator('.dial-call').isDisabled());
  await tap('.dial-key[data-key="2"]'); await tap('.dial-back'); await tap('.dial-key[data-key="1"]');
  check('the keypad shows who the number belongs to', (await page.locator('.dial-who').textContent()).includes('Suri Friedman'));
  const before = voiceCalls.filter(c => c.step === 'call').length;
  await tap('.dial-call');
  const last = voiceCalls.filter(c => c.step === 'call');
  check('the keypad calls the number from the Kvisa line', last.length === before + 1 && JSON.parse(last[last.length - 1].body).to === '8455550201');
  await page.fill('.dial-display', '(212) 555-1234');
  check('a number can also be typed or pasted', !(await page.locator('.dial-call').isDisabled()));
  await nav('messages'); await tap('.tab[data-tab="contacts"]'); await page.fill('[data-live="msgContactSearch"]', 'Suri'); await tap('.conv-row:has-text("Suri Friedman")');
  check('a person\'s conversation shows their calls', await page.locator('.call-chip', { hasText: 'answered by Abraham' }).count() === 1);
  // in Practice mode, taking the line still really changes who gets calls
  await nav('messages');
  await tap('[data-action="practice-start"]');
  check('practice mode is on', await page.locator('.practice-bar').count() === 1);
  await tap('[data-action="open-take-line"]');
  await page.fill('.modal [data-bind="name"]', 'Chaim Practice'); await page.fill('.modal [data-bind="phone"]', '845-555-7777');
  await tap('.modal [data-action="take-line"]');
  const real = (await db()).app_settings[0];
  check('Take the line in Practice mode changes the real line', real.line_name === 'Chaim Practice' && real.line_phone === '+18455557777');
  check('the top bar shows it', (await page.locator('.line-pill').textContent()).includes('Chaim'));
  check('no JavaScript errors', errors.length === 0, errors.join(' | '));
  console.log(results.join('\n'));
  await browser.close();
  process.exit(results.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message.split('\n')[0]); process.exit(1); });
