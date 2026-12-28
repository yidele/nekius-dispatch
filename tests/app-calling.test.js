// Browser test for calling from inside the app. Run: NODE_PATH=$(npm root -g) node tests/app-calling.test.js [width]
// Twilio's calling library is replaced by a small fake; the phone function by canned answers.
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const width = Number(process.argv[2] || 390);
const results = []; const check = (n, ok, x = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '  — ' + x : ''}`);
const CS = 'CA' + 'a'.repeat(32), CONF = 'kv-' + CS;
const FAKE_SDK = `window.Twilio = { Device: class {
  constructor(token){ window.__tw = { token, connects: [], muted: null, hungUp: false }; this.audio = { isOutputSelectionSupported: false, availableOutputDevices: new Map() }; }
  on(){} updateToken(){}
  async connect({ params }){
    window.__tw.connects.push(params);
    const handlers = {}; const call = { parameters: { CallSid: '${CS}' }, on(ev, fn){ (handlers[ev] = handlers[ev] || []).push(fn); },
      mute(m){ window.__tw.muted = m; }, disconnect(){ window.__tw.hungUp = true; (handlers.disconnect || []).forEach(f => f(call)); } };
    setTimeout(() => (handlers.accept || []).forEach(f => f(call)), 50);
    return call;
  } } };`;
(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width, height: 844 }, permissions: ['microphone'] })).newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const voice = [];
  page.on('dialog', d => d.accept());
  await page.route('**/supabase.js', r => r.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(path.join(__dirname, 'fake-supabase.js'), 'utf8') }));
  await page.route('**/@twilio/voice-sdk**', r => r.fulfill({ contentType: 'application/javascript', body: FAKE_SDK }));
  await page.route('**/functions/v1/voice**', async r => {
    const step = new URL(r.request().url()).searchParams.get('step');
    const body = r.request().postData() ? JSON.parse(r.request().postData()) : null;
    voice.push({ step, body });
    const ok = b => r.fulfill({ contentType: 'application/json', body: JSON.stringify(b) });
    if (step === 'status') return ok({ ready: true });
    if (step === 'token') return ok({ token: 'TOKEN123' });
    if (step === 'add') {   // the phone function would dial the new person and put the first on hold
      await page.evaluate(([conf, to]) => { const d = window.__db; d.calls.find(c => c.conference === conf).on_hold = true;
        d.calls.push({ id: 51, direction: 'out', phone: to, status: 'ringing', conference: conf, created_at: new Date().toISOString() }); }, [CONF, body.to]);
      return ok({ ok: true });
    }
    if (step === 'merge') { await page.evaluate(conf => window.__db.calls.filter(c => c.conference === conf).forEach(c => c.on_hold = false), CONF); return ok({ ok: true }); }
    return ok({ ok: true });
  });
  await page.route('https://photon.komoot.io/**', r => r.abort());
  await page.addInitScript(() => { navigator.audioSession = { type: 'auto' }; });   // the iPhone setting for earpiece / speaker
  await page.goto('file://' + path.join(__dirname, '..', 'index.html'));
  const tap = async sel => { await page.locator(sel).locator('visible=true').first().click({ timeout: 8000 }); await page.waitForTimeout(150); };
  const nav = async r => { if (await page.locator('.menu-btn').isVisible()) await tap('[data-action="toggle-menu"]'); await tap(`.nav-item[data-nav="${r}"]`); };
  const tw = () => page.evaluate(() => window.__tw);

  await tap('[data-action="switch-auth"]');
  await page.fill('#auth-name', 'Yidel K'); await page.fill('#auth-email', 'o@x.com'); await page.fill('#auth-password', 'secret123');
  await tap('[data-action="do-signup"]');
  await page.evaluate(() => {
    window.__db.volunteers.push({ id: 'v1', name: 'Suri Friedman', phone: '845-555-0201', status: 'active', available_days: [] });
    window.__db.drivers.push({ id: 'd1', name: 'Moshe Klein', phone: '845-555-0301', status: 'active' });
  });
  await page.evaluate(() => loadAll()); await page.waitForTimeout(400);

  // dial from the keypad: the call screen opens right away, no call to your own phone
  await nav('calls'); await tap('.tab[data-tab="keypad"]');
  for (const k of '787') await tap(`.dial-key[data-key="${k}"]`);   // S-U-R(i) on the keys
  check('typing letters on the keys suggests a contact by name', await page.locator('.dial-sugg', { hasText: 'Suri Friedman' }).count() === 1);
  await page.fill('.dial-display', '5550');
  check('typing part of a number suggests contacts with that number', await page.locator('.dial-sugg').count() === 2);
  await page.fill('.dial-display', '5534');   // K-L-E-I(n)
  await page.waitForTimeout(100);
  check('any word of the name works (last name)', await page.locator('.dial-sugg', { hasText: 'Moshe Klein' }).count() === 1);
  await page.fill('.dial-display', '78');
  await tap('.dial-sugg:has-text("Suri")');
  check('tapping a suggestion fills in the number', (await page.locator('.dial-display').inputValue()) === '(845) 555-0201');
  await tap('.dial-call');
  await page.waitForTimeout(200);
  check('pressing Call opens the call screen in the app', await page.locator('.call-screen').count() === 1);
  check('the call goes out from the app with a calling pass', (await tw())?.token === 'TOKEN123' && (await tw()).connects[0]?.To === '+18455550201');
  check('the old way (ringing your cell first) is not used', !voice.some(v => v.step === 'call'));
  check('the screen shows who you are calling', (await page.locator('.call-name').textContent()) === 'Suri Friedman');
  check('it says Calling… until they pick up', /Calling|Connecting/.test(await page.locator('.call-status').textContent()));

  // the phone function logs the person as ringing, then answered
  await page.evaluate(conf => window.__db.calls.push({ id: 50, direction: 'out', phone: '8455550201', status: 'ringing', conference: conf, created_at: new Date().toISOString() }), CONF);
  await page.waitForTimeout(3300);
  check('then Ringing…', (await page.locator('.call-status').textContent()).includes('Ringing'));
  await page.evaluate(() => { const c = window.__db.calls.find(c => c.id === 50); c.status = 'answered'; c.answered_at = new Date(Date.now() - 5000).toISOString(); });
  await page.waitForTimeout(3300);
  check('when they answer, a timer runs', /^0:0\d$/.test((await page.locator('.call-status').textContent()).trim()), await page.locator('.call-status').textContent());

  await tap('[data-action="call-mute"]');
  check('the call starts on the earpiece, not the speaker', await page.evaluate(() => navigator.audioSession.type) === 'play-and-record');
  await tap('[data-action="call-speaker"]');
  check('Speaker switches to the speaker', await page.evaluate(() => navigator.audioSession.type) === 'auto');
  await tap('[data-action="call-speaker"]');
  check('and back to the earpiece', await page.evaluate(() => navigator.audioSession.type) === 'play-and-record');
  check('Mute mutes the microphone', (await tw()).muted === true && await page.locator('.call-btn-r.on').count() === 1);
  await tap('[data-action="call-mute"]');

  await tap('[data-panel="pad"]');
  await tap('.call-pad [data-key="1"]'); await tap('.call-pad [data-key="#"]');
  await page.waitForTimeout(900);
  const dt = voice.find(v => v.step === 'dtmf');
  check('the keypad sends tones to the other person', dt && dt.body.digits === '1#' && dt.body.conf === CONF, JSON.stringify(dt));
  await tap('[data-action="call-panel"][data-panel=""]');

  await tap('[data-action="call-hold"]');
  check('Hold puts them on hold', voice.some(v => v.step === 'hold' && v.body.hold === true && v.body.row === 50));
  await page.evaluate(() => { window.__db.calls.find(c => c.id === 50).on_hold = true; });
  await tap('[data-action="call-hold"]');
  check('and Resume takes them off', voice.some(v => v.step === 'hold' && v.body.hold === false));
  await page.evaluate(() => { window.__db.calls.find(c => c.id === 50).on_hold = false; });

  // add a second person by name, then merge
  await tap('[data-panel="add"]');
  check('Add call opens a keypad, with a Contacts tab', await page.locator('.call-screen .dial-grid').count() === 1 && await page.locator('[data-action="call-add-mode"][data-mode="contacts"]').count() === 1);
  for (const k of '6674') await tap(`.call-screen .dial-key[data-key="${k}"]`);   // M-O-S-H
  await tap('.call-screen .dial-sugg:has-text("Moshe Klein")');
  await tap('.call-screen .dial-call');
  check('Add call dials the second person', voice.some(v => v.step === 'add' && v.body.to === '8455550301'));
  await page.waitForTimeout(3300);
  check('both people show, the first on hold', await page.locator('.call-person').count() === 2 && await page.locator('.call-person', { hasText: 'On hold' }).count() === 1);
  await page.evaluate(() => { const c = window.__db.calls.find(c => c.id === 51); c.status = 'answered'; c.answered_at = new Date().toISOString(); });
  await page.waitForTimeout(3300);
  check('Merge and Swap are with the other buttons; no Hold/Resume on the people', await page.locator('.call-grid [data-action="call-swap"]').count() === 1 && await page.locator('.call-grid [data-action="call-merge"]').count() === 1 && await page.locator('.call-person button', { hasText: /Hold|Resume/ }).count() === 0);
  let n0 = voice.length;
  await tap('[data-action="call-swap"]');
  const sw = voice.slice(n0).filter(v => v.step === 'hold');
  check('Swap: the one on hold comes back and the other goes on hold by itself', sw.some(v => v.body.row === 50 && v.body.hold === false) && sw.some(v => v.body.row === 51 && v.body.hold === true));
  await page.evaluate(() => { const d = window.__db.calls; d.find(c => c.id === 50).on_hold = false; d.find(c => c.id === 51).on_hold = true; });
  n0 = voice.length;
  await tap('.call-person:has-text("Moshe")');
  const fo = voice.slice(n0).filter(v => v.step === 'hold');
  check('tapping a person talks to them, the other goes on hold', fo.some(v => v.body.row === 51 && v.body.hold === false) && fo.some(v => v.body.row === 50 && v.body.hold === true));
  await page.evaluate(() => { const d = window.__db.calls; d.find(c => c.id === 50).on_hold = true; d.find(c => c.id === 51).on_hold = false; });
  await page.waitForTimeout(3300);
  await tap('[data-action="call-merge"]');
  await page.waitForTimeout(3300);
  check('Merge puts everyone together', voice.some(v => v.step === 'merge') && await page.locator('.call-person', { hasText: 'On hold' }).count() === 0);
  check('a merged call says Conference', (await page.locator('.call-name').textContent()) === 'Conference' && (await page.locator('.call-status').textContent()).includes('merged'));
  check('a merged call has no Swap or Merge', await page.locator('[data-action="call-swap"]').count() === 0 && await page.locator('[data-action="call-merge"]').count() === 0);
  n0 = voice.length;
  await tap('[data-action="call-hold"]');
  check('Hold on a conference holds everyone', voice.slice(n0).filter(v => v.step === 'hold' && v.body.hold === true).length === 2);
  await page.evaluate(conf => window.__db.calls.filter(c => c.conference === conf).forEach(c => c.on_hold = true), CONF);
  await page.waitForTimeout(3300);
  n0 = voice.length;
  await tap('[data-action="call-hold"]');
  check('and Resume brings everyone back', voice.slice(n0).filter(v => v.step === 'hold' && v.body.hold === false).length === 2);
  await page.evaluate(conf => window.__db.calls.filter(c => c.conference === conf).forEach(c => c.on_hold = false), CONF);
  await page.waitForTimeout(3300);
  await tap('.call-person:has-text("Moshe") [data-action="call-drop"]');
  check('one person can be dropped from the call', voice.some(v => v.step === 'drop' && v.body.row === 51));
  check('and they leave the screen right away; back to a normal call', await page.locator('.call-person').count() === 0 && (await page.locator('.call-name').textContent()) === 'Suri Friedman');

  // use the app during the call, text the person, come back
  await tap('[data-action="call-minimize"]');
  check('you can leave the call screen and use the app; a green bar shows the call', await page.locator('.call-screen').count() === 0 && await page.locator('.call-bar').count() === 1);
  await nav('volunteers');
  await tap('.list-card:has-text("Suri Friedman") [data-action="call-out"]');
  check('tapping a number during a call opens Add call with it filled in', await page.locator('.call-screen .dial-display').count() === 1 && (await page.locator('.call-screen .dial-display').inputValue()) === '(845) 555-0201');
  await tap('.call-screen [data-action="call-panel"][data-panel=""]');
  await tap('[data-action="call-minimize"]');
  await nav('clients');
  check('the bar stays while moving around the app', await page.locator('.call-bar').count() === 1);
  await tap('.call-bar');
  await tap('[data-action="call-message"]');
  check('Message opens a text to the person you are talking to, the call keeps going', await page.locator('.call-bar').count() === 1 && await page.locator('.thread-head, .bubbles').count() > 0);
  await tap('.call-bar');

  await tap('[data-action="call-hangup"]');
  check('the red button hangs up', (await tw()).hungUp === true && await page.locator('.call-screen').count() === 0 && await page.locator('.call-bar').count() === 0);
  check('no JavaScript errors', errors.length === 0, errors.join(' | '));
  console.log(results.join('\n'));
  await browser.close();
  process.exit(results.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message.split('\n')[0]); process.exit(1); });
