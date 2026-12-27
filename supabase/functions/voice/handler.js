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
      return new Response('', { status: 204 });
    }
  }
  return new Response('Unknown step', { status: 400 });
}
