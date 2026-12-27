// Supabase wrapper for handler.js: the database through its REST API with the service key,
// Twilio with the account's Auth Token (an Edge Function secret).
import { handle } from './handler.js';

const SB = Deno.env.get('SUPABASE_URL')!;
const SR = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const AUTH_TOKEN = Deno.env.get('TWILIO_AUTH_TOKEN') || '';
const H = { apikey: SR, Authorization: `Bearer ${SR}`, 'Content-Type': 'application/json' };
const where = (w: Record<string, unknown>) => Object.entries(w).map(([k, v]) => `${k}=eq.${encodeURIComponent(String(v))}`).join('&');

const env = {
  publicBase: `${SB}/functions/v1/voice`,
  authToken: AUTH_TOKEN,
  now: () => new Date().toISOString(),
  async settings() {
    const r = await fetch(`${SB}/rest/v1/app_settings?id=eq.1&select=kvisa_number,twilio_account_sid,line_name,line_phone,call_confirm,twiml_app_sid`, { headers: H });
    return (await r.json())[0] || {};
  },
  async insertCall(row: Record<string, unknown>) {
    const r = await fetch(`${SB}/rest/v1/calls`, { method: 'POST', headers: { ...H, Prefer: 'return=representation,resolution=ignore-duplicates' }, body: JSON.stringify(row) });
    return (await r.json())[0] || {};
  },
  async getCall(w: Record<string, unknown>) {
    const r = await fetch(`${SB}/rest/v1/calls?${where(w)}&limit=1`, { headers: H });
    return (await r.json())[0] || null;
  },
  async updateCall(w: Record<string, unknown>, patch: Record<string, unknown>) {
    await fetch(`${SB}/rest/v1/calls?${where(w)}`, { method: 'PATCH', headers: H, body: JSON.stringify(patch) });
  },
  async listCalls(w: Record<string, unknown>) {
    const r = await fetch(`${SB}/rest/v1/calls?${where(w)}&order=id`, { headers: H });
    return await r.json();
  },
  async getProfile(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    const r = await fetch(`${SB}/rest/v1/profiles?id=eq.${id}&select=id,name,email,phone`, { headers: H });
    return (await r.json())[0] || null;
  },
  async saveSettings(patch: Record<string, unknown>) {
    await fetch(`${SB}/rest/v1/app_settings?id=eq.1`, { method: 'PATCH', headers: H, body: JSON.stringify(patch) });
  },
  // the app's calling key lives in a table only this function can read
  async getVoiceKey() {
    const r = await fetch(`${SB}/rest/v1/voice_keys?id=eq.1&select=api_key_sid,api_key_secret`, { headers: H });
    return (await r.json())[0] || null;
  },
  async saveVoiceKey(k: Record<string, string>) {
    await fetch(`${SB}/rest/v1/voice_keys`, { method: 'POST', headers: { ...H, Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ id: 1, ...k }) });
  },
  async userFromToken(token: string) {
    if (!token) return null;
    const r = await fetch(`${SB}/auth/v1/user`, { headers: { apikey: SR, Authorization: `Bearer ${token}` } });
    if (!r.ok) return null;
    const u = await r.json();
    const p = await fetch(`${SB}/rest/v1/profiles?id=eq.${u.id}&select=id,name,email,phone`, { headers: H });
    return (await p.json())[0] || null;   // only people with app access
  },
  twilioAuth(s: { twilio_account_sid: string }) { return 'Basic ' + btoa(`${s.twilio_account_sid}:${AUTH_TOKEN}`); },
  async twilioPost(s: { twilio_account_sid: string }, path: string, form: Record<string, string | string[]>) {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${s.twilio_account_sid}${path}`, {
      method: 'POST', headers: { Authorization: env.twilioAuth(s), 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const d = await r.json().catch(() => ({}));
    return { ok: r.ok, sid: d.sid, callSid: d.call_sid, secret: d.secret, message: d.message };
  },
  twilioGet(s: { twilio_account_sid: string }, path: string) {
    // without the Auth Token, try anyway: recordings are open to their link unless the account requires a login for them
    return fetch(`https://api.twilio.com/2010-04-01/Accounts/${s.twilio_account_sid}${path}`, AUTH_TOKEN ? { headers: { Authorization: env.twilioAuth(s) } } : {});
  },
};

Deno.serve(req => handle(req, env));
