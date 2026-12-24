import { handle, twilioSignature } from '../supabase/functions/voice/handler.js';
const results = []; const check = (n, ok, x='') => results.push(`${ok?'PASS':'FAIL'}  ${n}${x?'  — '+x:''}`);
const calls = []; let id = 0; const posted = [];
const settings = { kvisa_number:'+18458858472', twilio_account_sid:'ACx', line_name:'Yidel', line_phone:'+18455585118', call_confirm:true };
const match = (r, w) => Object.entries(w).every(([k,v]) => String(r[k]) === String(v));
const env = {
  publicBase: 'https://x.supabase.co/functions/v1/voice', authToken: 'tok', now: () => '2026-12-24T10:00:00Z',
  settings: async () => settings,
  insertCall: async row => { const r = { id: ++id, ...row }; calls.push(r); return r; },
  getCall: async w => calls.find(r => match(r, w)) || null,
  updateCall: async (w, p) => calls.filter(r => match(r, w)).forEach(r => Object.assign(r, p)),
  userFromToken: async t => t === 'good' ? { id: 'u1', name: 'Yidel', phone: '+18455585118' } : null,
  twilioPost: async (s, path, form) => { posted.push({ path, form }); return { ok: true, sid: 'CAout' }; },
  twilioGet: async () => new Response('MP3DATA'),
};
const tw = async (query, params) => {
  const url = env.publicBase + '?' + query;
  const sig = await twilioSignature('tok', url, params);
  return handle(new Request(url, { method: 'POST', headers: { 'X-Twilio-Signature': sig, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) }), env);
};
// 1. incoming, answered with 1
let r = await (await tw('step=in', { CallSid: 'CA1', From: '+18455550101', To: '+18458858472' })).text();
check('incoming rings whoever has the line, with the press-1 step', r.includes('<Number url=') && r.includes('+18455585118') && r.includes('step=whisper'), r);
check('a call row is saved', calls[0]?.direction === 'in' && calls[0].phone === '8455550101' && calls[0].line_name === 'Yidel');
const wurl = r.match(/url="([^"]+)"/)[1].replace(/&amp;/g, '&').split('?')[1];
r = await (await tw(wurl, { CallSid: 'CAleg' })).text();
check('the dispatcher hears "press 1"', r.includes('Press 1') && r.includes('<Gather'));
const aurl = r.match(/action="([^"]+)"/)[1].replace(/&amp;/g, '&').split('?')[1];
r = await (await tw(aurl, { Digits: '1' })).text();
check('pressing 1 connects', !r.includes('Hangup') && calls[0].status === 'answered');
r = await (await tw('step=after', { CallSid: 'CA1', DialCallStatus: 'completed', DialCallDuration: '95' })).text();
check('after the talk: hang up, 95 seconds saved', r.includes('<Hangup/>') && calls[0].duration === 95);
// 2. incoming, not answered → voicemail
await tw('step=in', { CallSid: 'CA2', From: '+18455550102' });
r = await (await tw('step=after', { CallSid: 'CA2', DialCallStatus: 'completed', DialCallDuration: '3' })).text();
check('picked up without pressing 1 (a cell voicemail) → Kvisa voicemail', r.includes('<Record') && calls[1].status === 'missed');
await tw('step=recording&call=CA2', { RecordingStatus: 'completed', RecordingDuration: '12', RecordingSid: 'RE1' });
check('the voicemail is saved', calls[1].status === 'voicemail' && calls[1].voicemail_sid === 'RE1' && calls[1].voicemail_seconds === 12);
// 3. a forged request is refused
r = await handle(new Request(env.publicBase + '?step=in', { method: 'POST', headers: { 'X-Twilio-Signature': 'fake' }, body: 'CallSid=CA9' }), env);
check('a request not from Twilio is refused', r.status === 403);
// 4. calling out
r = await handle(new Request(env.publicBase + '?step=call', { method: 'POST', headers: { Authorization: 'Bearer good' }, body: JSON.stringify({ to: '(845) 555-0201' }) }), env);
const out = calls.find(c => c.direction === 'out');
check('calling out rings the dispatcher first, from the Kvisa number', r.status === 200 && posted[0].form.To === '+18455585118' && posted[0].form.From === '+18458858472' && out.call_sid === 'CAout', JSON.stringify(posted[0]));
r = await (await tw(`step=bridge&row=${out.id}`, { CallSid: 'CAout' })).text();
check('then dials the person showing the Kvisa number', r.includes('callerId="+18458858472"') && r.includes('+18455550201'), r);
await tw(`step=outdone&row=${out.id}`, { DialCallStatus: 'completed', DialCallDuration: '40' });
check('the outgoing call is logged', out.status === 'answered' && out.duration === 40);
r = await handle(new Request(env.publicBase + '?step=call', { method: 'POST', headers: { Authorization: 'Bearer bad' }, body: '{}' }), env);
check('not logged in: refused', r.status === 401);
// 5. voicemail audio
r = await handle(new Request(env.publicBase + `?step=audio&id=${calls[1].id}`, { headers: { Authorization: 'Bearer good' } }), env);
check('a logged-in dispatcher can play the voicemail', r.status === 200 && (await r.text()) === 'MP3DATA');
// 6. no one has the line → straight to voicemail; press-1 off → direct
settings.line_phone = null; r = await (await tw('step=in', { CallSid: 'CA3', From: '+18455550103' })).text();
check('nobody has the line: voicemail', r.includes('<Record') && !r.includes('<Dial'));
settings.line_phone = '+18455585118'; settings.call_confirm = false; r = await (await tw('step=in', { CallSid: 'CA4', From: '+18455550104' })).text();
check('press-1 turned off: rings straight through', r.includes('<Number>+18455585118</Number>'));
console.log(results.join('\n'));
