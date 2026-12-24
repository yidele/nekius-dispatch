// A small in-memory stand-in for supabase-js, loaded instead of the real library in browser tests.
// Tables are plain arrays in window.__db; tests can push rows into them and call loadAll().
(function(){
  const db = window.__db = {
    clients:[], volunteers:[], drivers:[], requests:[], profiles:[], invites:[], recurring_requests:[], recurring_overrides:[],
    contacts:[], contact_lists:[], messages:[], posts:[], post_numbers:[], call_offers:[], calls:[],
    app_settings:[{id:1, sms_connected:false, sms_test:false, post_header:'Open calls:', post_footer:'Reply with the number to take a call',
      kvisa_number:'+18458858472', line_name:'Abraham Greenfeld', line_phone:'+18455585118', call_confirm:true,
      mashilach_address:'', mashilach_note:'', post_message_template:{before:'', between:' to ', after:''},
      driver_message_pickup_template:'Pick up from:\n{client_address}\n\nDeliver to:\n{volunteer_name}\n{volunteer_address}',
      driver_message_return_template:'Pick up from:\n{volunteer_name}\n{volunteer_address}\n\nDeliver to:\n{client_address}'}],
  };
  let session = null, nextId = 1000;
  const now = () => new Date().toISOString();
  function query(table){
    let op = 'select', payload = null, filters = [], single = false, maybe = false, orderBy = null, lim = null;
    const api = {
      select(){ return api; }, insert(p){ op = 'insert'; payload = p; return api; }, upsert(p){ op = 'upsert'; payload = p; return api; },
      update(p){ op = 'update'; payload = p; return api; }, delete(){ op = 'delete'; return api; },
      eq(k, v){ filters.push([k, v]); return api; }, order(c, o){ orderBy = [c, o?.ascending !== false]; return api; }, limit(n){ lim = n; return api; },
      single(){ single = true; return api; }, maybeSingle(){ maybe = true; return api; },
      then(res, rej){ return Promise.resolve(run()).then(res, rej); },
    };
    const match = r => filters.every(([k, v]) => String(r[k]) === String(v));
    function run(){
      const rows = db[table] || (db[table] = []);
      let out;
      if(op === 'insert' || op === 'upsert'){
        out = (Array.isArray(payload) ? payload : [payload]).map(p => {
          const row = {id: nextId++, created_at: now(), updated_at: now(), ...p};
          if(['clients','volunteers','drivers'].includes(table) && !row.status) row.status = 'active';
          if(table === 'volunteers' && !row.available_days) row.available_days = [];
          rows.push(row); return row;
        });
        if(!Array.isArray(payload)) single = true;
      } else if(op === 'update'){ out = rows.filter(match); out.forEach(r => Object.assign(r, payload, {updated_at: now()})); }
      else if(op === 'delete'){ db[table] = rows.filter(r => !match(r)); out = []; }
      else {
        out = rows.filter(match);
        if(orderBy){ const [c, asc] = orderBy; out = out.slice().sort((a, b) => (a[c] > b[c] ? 1 : a[c] < b[c] ? -1 : 0) * (asc ? 1 : -1)); }
        if(lim) out = out.slice(0, lim);
      }
      out = JSON.parse(JSON.stringify(out));
      return {data: (single || maybe) ? (out[0] || null) : out, error: single && !out[0] && op !== 'delete' ? {message: 'Not found'} : null};
    }
    return api;
  }
  const digits10 = p => String(p || '').replace(/\D/g, '').slice(-10);
  const rpcs = {
    generate_recurring_requests: () => 0,
    set_my_name: a => { const p = db.profiles.find(x => x.id === session?.user.id); if(p) p.name = a.new_name; return null; },
    set_my_phone: a => { const d = digits10(a.p_phone); if(d.length !== 10) throw new Error('Enter a 10-digit phone number');
      db.profiles.find(x => x.id === session.user.id).phone = '+1' + d; return '+1' + d; },
    take_line: a => { const d = digits10(a.p_phone); if(d.length !== 10) throw new Error('Enter a 10-digit phone number');
      Object.assign(db.app_settings[0], {line_name: a.p_name.trim(), line_phone: '+1' + d, line_since: now()});
      db.profiles.find(x => x.id === session.user.id).phone = '+1' + d;
      return {line_name: a.p_name.trim(), line_phone: '+1' + d}; },
  };
  const listeners = [];
  const auth = {
    async getSession(){ return {data: {session}}; },
    onAuthStateChange(cb){ listeners.push(cb); return {data: {subscription: {unsubscribe(){}}}}; },
    async signUp({email, options}){
      const id = 'user-' + (nextId++);
      db.profiles.push({id, email, name: options?.data?.name || '', role: db.profiles.length ? 'dispatcher' : 'editor', created_at: now()});
      session = {user: {id, email}, access_token: 'token-' + id};
      return {data: {session, user: session.user}, error: null};
    },
    async signInWithPassword({email}){
      const p = db.profiles.find(x => x.email === email); if(!p) return {error: {message: 'Invalid login credentials'}};
      session = {user: {id: p.id, email}, access_token: 'token-' + p.id}; return {data: {session}, error: null};
    },
    async signOut(){ session = null; listeners.forEach(cb => cb('SIGNED_OUT', null)); return {error: null}; },
  };
  window.supabase = { createClient(){ return {
    from: query, auth,
    async rpc(fn, args){ try{ return {data: rpcs[fn] ? rpcs[fn](args || {}) : null, error: null}; }catch(e){ return {data: null, error: {message: e.message}}; } },
    channel(){ const ch = {on(){ return ch; }, subscribe(){ return ch; }}; return ch; },
    removeChannel(){},
  }; } };
})();
