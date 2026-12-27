// The Kvisa phone line. Twilio asks this function what to do at each step of a call; the app uses it to
// call out from the Kvisa number and to play voicemails. Plain JavaScript so it runs in Deno (Supabase)
// and in Node for tests: everything outside (the database, Twilio, the clock) comes in through `env`.
//
// Incoming:  step=in      → ring whoever has the line ("Kvisa call, press 1"), else voicemail
//            step=whisper → what the dispatcher hears before being connected
//            step=accept  → they pressed 1: connect
//            step=after   → nobody took it: voicemail
//            step=recording → the voicemail is saved
// Outgoing:  step=call    → (app) ring the dispatcher's own phone first …
//            step=bridge  → … then dial the person, showing the Kvisa number
//            step=outdone → how it went
// App:       step=audio   → a voicemail recording, for logged-in dispatchers only
//            step=status  → whether the line is connected
// Calling from inside the app (the app is the phone; each call is a small conference so hold/add/merge work):
//            step=token   → (app) a short-lived Twilio calling pass for this dispatcher
//            step=client  → (Twilio) the app started a call: dial the person into the conference, join the app to it
//            step=add / hold / merge / drop / dtmf → (app) control the call
//            step=pstatus → (Twilio) a person in the conference is ringing / answered / hung up

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const xml = body => new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<Response>${body}</Response>`, { headers: { 'Content-Type': 'text/xml' } });
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
const escXml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const last10 = p => String(p || '').replace(/\D/g, '').slice(-10);
const e164 = p => '+1' + last10(p);

// Twilio signs each request: HMAC-SHA1 of the full URL plus the sorted form fields, with the account's Auth Token
export async function twilioSignature(authToken, url, params) {
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join('');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(authToken), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

export async function handle(req, env) {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  const url = new URL(req.url);
  const step = url.searchParams.get('step') || 'in';
  const publicUrl = env.publicBase + url.search;           // the address Twilio called (behind Supabase's gateway)
  const link = (s, extra = {}) => escXml(env.publicBase + '?' + new URLSearchParams({ step: s, ...extra }).toString());

  // ---------- from the app ----------
  // whether the line can call out and play voicemails (the Twilio Auth Token is set); reveals nothing else
  if (step === 'status') return json({ ready: !!env.authToken });
  if (APP_STEPS.includes(step)) {
    const user = await env.userFromToken((req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''));
    if (!user) return json({ error: 'Please log in again' }, 401);
    if (!env.authToken) return json({ error: 'The phone line is not connected yet' }, 503);
    const settings = await env.settings();
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
    if (step === 'token') {
      try {
        const { key, appSid } = await ensureAppCalling(env, settings);
        return json({ token: await accessToken(key, settings.twilio_account_sid, appSid, user.id), identity: user.id });
      } catch (e) { return json({ error: e.message }, 502); }
    }
    const conf = String(body.conf || '');
    if (!/^kv-CA[0-9a-f]{32}$/.test(conf)) return json({ error: 'No such call' }, 400);
    const rows = (await env.listCalls({ conference: conf })).filter(r => r.made_by === user.id);
    if (!rows.length) return json({ error: 'No such call' }, 404);
    const live = rows.filter(r => !r.ended_at);
    const confSid = async () => {
      const r = await env.twilioGet(settings, `/Conferences.json?FriendlyName=${encodeURIComponent(conf)}&Status=in-progress`);
      return (await r.json().catch(() => ({}))).conferences?.[0]?.sid;
    };
    const setHold = async (row, hold) => {
      const sid = await confSid(); if (!sid || !row.call_sid) return;
      await env.twilioPost(settings, `/Conferences/${sid}/Participants/${row.call_sid}.json`, { Hold: hold ? 'true' : 'false' });
      await env.updateCall({ id: row.id }, { on_hold: hold });
    };
    if (step === 'add') {
      const to = last10(body.to);
      if (to.length !== 10) return json({ error: 'That number is not complete' }, 400);
      for (const r of live) if (!r.on_hold) await setHold(r, true);   // like a phone: the others wait on hold
      const row = await dialIntoConference(env, settings, conf, to, user);
      return row.error ? json({ error: row.error }, 502) : json({ ok: true, id: row.id });
    }
    const row = rows.find(r => r.id === Number(body.row));
    if (step === 'hold') { if (!row) return json({ error: 'No such call' }, 404); await setHold(row, !!body.hold); return json({ ok: true }); }
    if (step === 'merge') { for (const r of live) if (r.on_hold) await setHold(r, false); return json({ ok: true }); }
    if (step === 'drop') {
      if (!row?.call_sid) return json({ error: 'No such call' }, 404);
      await env.twilioPost(settings, `/Calls/${row.call_sid}.json`, { Status: 'completed' });
      return json({ ok: true });
    }
    if (step === 'dtmf') {
      // conferences don't pass keypad tones along, so play them straight to the person, then put them back in the call
      const digits = String(body.digits || '').replace(/[^0-9*#]/g, '').slice(0, 20);
      const target = row || live.find(r => !r.on_hold && r.answered_at);
      if (!digits || !target?.call_sid) return json({ error: 'No one to send to' }, 400);
      await env.twilioPost(settings, `/Calls/${target.call_sid}.json`, { Twiml: `<Response><Play digits="w${digits}"/><Dial><Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="false">${conf}</Conference></Dial></Response>` });
      return json({ ok: true });
    }
  }
  if (step === 'call' || step === 'audio') {
    const user = await env.userFromToken((req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''));
    if (!user) return json({ error: 'Please log in again' }, 401);
    const settings = await env.settings();
    if (step === 'audio') {
      const row = await env.getCall({ id: Number(url.searchParams.get('id')) });
      if (!row || !row.voicemail_sid) return json({ error: 'No voicemail' }, 404);
      const audio = await env.twilioGet(settings, `/Recordings/${row.voicemail_sid}.mp3`);
      if (!audio.ok) return json({ error: env.authToken ? 'Could not load the voicemail' : 'Voicemails play once the Twilio Auth Token is saved in Supabase' }, 502);
      return new Response(audio.body, { headers: { 'Content-Type': 'audio/mpeg', ...CORS } });
    }
    const body = await req.json().catch(() => ({}));
    const to = last10(body.to), mine = last10(body.from || user.phone);
    if (to.length !== 10) return json({ error: 'That number is not complete' }, 400);
    if (mine.length !== 10) return json({ error: 'Add your phone number first' }, 400);
    const row = await env.insertCall({ direction: 'out', phone: to, line_name: user.name, line_phone: e164(mine), made_by: user.id, status: 'ringing' });
    // ring the dispatcher's own phone first; when they answer, Twilio asks step=bridge what to do
    const r = await env.twilioPost(settings, '/Calls.json', {
      To: e164(mine), From: settings.kvisa_number, Url: env.publicBase + '?step=bridge&row=' + row.id,
      StatusCallback: env.publicBase + '?step=outstatus&row=' + row.id, StatusCallbackEvent: 'completed',
    });
    if (!r.ok) { await env.updateCall({ id: row.id }, { status: 'failed' }); return json({ error: r.message || 'Twilio did not place the call' }, 502); }
    await env.updateCall({ id: row.id }, { call_sid: r.sid });
    return json({ ok: true, id: row.id });
  }

  // ---------- from Twilio ----------
  const params = req.method === 'POST' ? Object.fromEntries(new URLSearchParams(await req.text())) : {};
  if (env.authToken) {
    const expected = await twilioSignature(env.authToken, publicUrl, params);
    if (expected !== req.headers.get('X-Twilio-Signature')) return new Response('Forbidden', { status: 403 });
  }
  const settings = await env.settings();
  const voicemail = (callSid) => `<Say>You've reached Kvisa. Please leave a message after the tone.</Say>` +
    `<Record maxLength="180" timeout="5" playBeep="true" action="${link('bye')}" recordingStatusCallback="${link('recording', { call: callSid })}" recordingStatusCallbackMethod="POST"/>`;

  switch (step) {
    case 'client': {
      // the app pressed Call: params.To is the number, params.From is "client:<dispatcher id>"
      const to = last10(params.To), userId = String(params.From || '').replace(/^client:/, '');
      if (to.length !== 10) return xml('<Say>That number is not complete.</Say><Hangup/>');
      const user = await env.getProfile(userId);
      if (!user) return xml('<Hangup/>');
      const conf = 'kv-' + params.CallSid;
      const row = await dialIntoConference(env, settings, conf, to, user);
      if (row.error) return xml('<Say>The call could not be placed.</Say><Hangup/>');
      return xml(`<Dial><Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true" waitUrl="">${conf}</Conference></Dial>`);
    }
    case 'pstatus': {
      const row = await env.getCall({ id: Number(url.searchParams.get('row')) });
      if (!row) return new Response(null, { status: 204 });
      const st = params.CallStatus;
      if (st === 'ringing' && row.status !== 'answered') await env.updateCall({ id: row.id }, { status: 'ringing' });
      else if (st === 'in-progress') await env.updateCall({ id: row.id }, { status: 'answered', answered_at: row.answered_at || env.now() });
      else if (['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(st)) {
        const done = st === 'completed' && row.answered_at ? { status: 'answered', duration: Number(params.CallDuration || 0) }
          : { status: st === 'failed' ? 'failed' : 'no_answer' };
        await env.updateCall({ id: row.id }, { ...done, on_hold: false, ended_at: env.now() });
        // like a phone: when the last person hangs up, the call ends for the dispatcher too
        const others = (await env.listCalls({ conference: row.conference })).filter(r => r.id !== row.id && !r.ended_at);
        if (!others.length) {
          const r = await env.twilioGet(settings, `/Conferences.json?FriendlyName=${encodeURIComponent(row.conference)}&Status=in-progress`);
          const sid = (await r.json().catch(() => ({}))).conferences?.[0]?.sid;
          if (sid) await env.twilioPost(settings, `/Conferences/${sid}.json`, { Status: 'completed' });
        }
      }
      return new Response(null, { status: 204 });
    }
    case 'in': {
      await env.insertCall({ call_sid: params.CallSid, direction: 'in', phone: last10(params.From), line_name: settings.line_name, line_phone: settings.line_phone, status: 'ringing' });
      if (!settings.line_phone) return xml(voicemail(params.CallSid));
      const number = settings.call_confirm
        ? `<Number url="${link('whisper', { parent: params.CallSid })}" method="POST">${escXml(settings.line_phone)}</Number>`
        : `<Number>${escXml(settings.line_phone)}</Number>`;
      return xml(`<Dial timeout="25" answerOnBridge="true" action="${link('after')}" method="POST">${number}</Dial>`);
    }
    case 'whisper':
      // only a real person pressing 1 takes the call; a cell phone's own voicemail can't, so the caller gets Kvisa's voicemail
      return xml(`<Gather numDigits="1" timeout="8" action="${link('accept', { parent: url.searchParams.get('parent') })}" method="POST"><Say>Kvisa call. Press 1 to answer.</Say></Gather><Hangup/>`);
    case 'accept':
      if (params.Digits !== '1') return xml('<Hangup/>');
      await env.updateCall({ call_sid: url.searchParams.get('parent') }, { status: 'answered', answered_at: env.now() });
      return xml('');
    case 'after': {
      const row = await env.getCall({ call_sid: params.CallSid });
      const answered = row?.answered_at || (!settings.call_confirm && params.DialCallStatus === 'completed');
      if (answered) {
        await env.updateCall({ call_sid: params.CallSid }, { status: 'answered', answered_at: row?.answered_at || env.now(), duration: Number(params.DialCallDuration || 0), ended_at: env.now() });
        return xml('<Hangup/>');
      }
      await env.updateCall({ call_sid: params.CallSid }, { status: 'missed' });
      return xml(voicemail(params.CallSid));
    }
    case 'recording':
      if (params.RecordingStatus === 'completed' && Number(params.RecordingDuration) >= 2)
        await env.updateCall({ call_sid: url.searchParams.get('call') }, { status: 'voicemail', voicemail_sid: params.RecordingSid, voicemail_seconds: Number(params.RecordingDuration), ended_at: env.now() });
      return xml('');
    case 'bye':
      return xml('<Say>Thank you. Goodbye.</Say><Hangup/>');
    case 'bridge': {
      const row = await env.getCall({ id: Number(url.searchParams.get('row')) });
      if (!row) return xml('<Hangup/>');
      // only a person pressing 1 connects: if the cell's voicemail answers, nobody gets called
      if (params.Digits !== '1') return xml(`<Gather numDigits="1" timeout="8" action="${link('bridge', { row: row.id })}" method="POST"><Say>Kvisa call. Press 1 to connect.</Say></Gather><Hangup/>`);
      return xml(`<Say>Connecting your Kvisa call.</Say><Dial callerId="${escXml(settings.kvisa_number)}" answerOnBridge="true" action="${link('outdone', { row: row.id })}" method="POST"><Number>${escXml(e164(row.phone))}</Number></Dial>`);
    }
    case 'outdone':
      await env.updateCall({ id: Number(url.searchParams.get('row')) }, params.DialCallStatus === 'completed'
        ? { status: 'answered', answered_at: env.now(), duration: Number(params.DialCallDuration || 0), ended_at: env.now() }
        : { status: 'no_answer', ended_at: env.now() });
      return xml('<Hangup/>');
    case 'outstatus': {
      // the dispatcher's own phone never answered
      const row = await env.getCall({ id: Number(url.searchParams.get('row')) });
      if (row && row.status === 'ringing') await env.updateCall({ id: row.id }, { status: 'no_answer', ended_at: env.now() });
      return new Response(null, { status: 204 });
    }
  }
  return new Response('Unknown step', { status: 400 });
}

const APP_STEPS = ['token', 'add', 'hold', 'merge', 'drop', 'dtmf'];

// dial a person into an app call; their row in `calls` follows the call (ringing, answered, ended)
async function dialIntoConference(env, settings, conf, to, user) {
  const row = await env.insertCall({ direction: 'out', phone: to, line_name: user.name, made_by: user.id, status: 'ringing', conference: conf });
  const r = await env.twilioPost(settings, `/Conferences/${encodeURIComponent(conf)}/Participants.json`, {
    From: settings.kvisa_number, To: e164(to), Beep: 'false', EarlyMedia: 'true', Timeout: '40',
    StartConferenceOnEnter: 'true', EndConferenceOnExit: 'false', Label: 'row' + row.id,
    StatusCallback: env.publicBase + '?step=pstatus&row=' + row.id, StatusCallbackMethod: 'POST',
    StatusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
  });
  if (!r.ok) { await env.updateCall({ id: row.id }, { status: 'failed', ended_at: env.now() }); return { error: r.message || 'Twilio did not place the call' }; }
  await env.updateCall({ id: row.id }, { call_sid: r.callSid || r.sid });
  return row;
}

// the first time anyone calls from the app: make the app's calling key and the Twilio "app" that points calls here
async function ensureAppCalling(env, settings) {
  let key = await env.getVoiceKey();
  if (!key) {
    const r = await env.twilioPost(settings, '/Keys.json', { FriendlyName: 'Kvisa app calling' });
    if (!r.ok || !r.secret) throw new Error('Could not set up app calling: ' + (r.message || 'no key'));
    key = { api_key_sid: r.sid, api_key_secret: r.secret };
    await env.saveVoiceKey(key);
  }
  let appSid = settings.twiml_app_sid;
  if (!appSid) {
    const r = await env.twilioPost(settings, '/Applications.json', { FriendlyName: 'Kvisa app calling', VoiceUrl: env.publicBase + '?step=client', VoiceMethod: 'POST' });
    if (!r.ok) throw new Error('Could not set up app calling: ' + (r.message || 'no app'));
    appSid = r.sid;
    await env.saveSettings({ twiml_app_sid: appSid });
  }
  return { key, appSid };
}

// a Twilio Access Token (a signed JWT) that lets this dispatcher's app place calls for one hour
const b64url = bytes => btoa(typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
export async function accessToken(key, accountSid, appSid, identity, nowSec = Math.floor(Date.now() / 1000)) {
  const header = { typ: 'JWT', alg: 'HS256', cty: 'twilio-fpa;v=1' };
  const payload = { jti: `${key.api_key_sid}-${nowSec}`, iss: key.api_key_sid, sub: accountSid, iat: nowSec, exp: nowSec + 3600,
    grants: { identity, voice: { outgoing: { application_sid: appSid }, incoming: { allow: false } } } };
  const enc = s => b64url(new TextEncoder().encode(JSON.stringify(s)));
  const data = enc(header) + '.' + enc(payload);
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key.api_key_secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return data + '.' + b64url(new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(data))));
}
