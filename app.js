/* ======================================================================
   Medication Orders — application logic
   ====================================================================== */

const AGE_GROUPS = [
  { key:'p1_7',     label:'1st week pups (P1 → P7)',   shortLabel:'1st week (P1-P7)',   bupreDil:'100', doses:{bupre:170, rymadil:10, lurocaine:15, domitor:20} },
  { key:'p8_14',    label:'2nd week pups (P8 → P14)',  shortLabel:'2nd week (P8-P14)',  bupreDil:'100', doses:{bupre:330, rymadil:20, lurocaine:30, domitor:40} },
  { key:'p15_21',   label:'3rd week pups (P15 → P21)', shortLabel:'3rd week (P15-P21)', bupreDil:'20',  doses:{bupre:100, rymadil:30, lurocaine:45, domitor:60} },
  { key:'juvenile', label:'Juvenile > P21',            shortLabel:'Juveniles (>P21)',   bupreDil:'20',  doses:{bupre:170, rymadil:50, lurocaine:75, domitor:100} },
  { key:'adults',   label:'Adults',                    shortLabel:'Adults',             bupreDil:'20',  doses:{bupre:330, rymadil:100, lurocaine:150, domitor:200} },
];
const MEDS = ['bupre','rymadil','lurocaine','domitor'];
const DAYS = [
  {key:'mon',label:'MONDAY'},{key:'tue',label:'TUESDAY'},{key:'wed',label:'WEDNESDAY'},
  {key:'thu',label:'THURSDAY'},{key:'fri',label:'FRIDAY'},{key:'sat',label:'SATURDAY'},{key:'sun',label:'SUNDAY'}
];
const DAY_OFFSET = {mon:0,tue:1,wed:2,thu:3,fri:4,sat:5,sun:6};

// Bumped on every release. Shown as a small tag next to the title so that,
// after re-uploading updated files, it's easy to confirm at a glance that
// the live site is actually serving the new version and not a cached copy
// of the old one.
const APP_VERSION = '2026-12-17.3';

/* ----------------------------- team spaces -----------------------------
   Two fully separate spaces share this one app (and this one Google Sheet):
   each has its own team roster, its own current/archived orders and its own
   PIN code. They never mix. "cossart" keeps the original, unprefixed sheet
   names (team/orders/entries/settings) so all the data that already exists
   stays exactly where it is — no migration needed. "bugeon" is a brand new,
   empty space: its data lives in its own sheets (bugeon_team, bugeon_orders,
   ...), created automatically the first time something is written there. */
const TEAM_SPACES = [
  { key:'cossart', label:'Cossart Team', prefix:'' },
  { key:'bugeon',  label:'Bugeon Team',  prefix:'bugeon_' },
];
const DEFAULT_PIN_BY_SPACE = { cossart:'2026', bugeon:'2027' };

// One-time migration: people who used the app before this update have their
// identity saved under the old, unprefixed key. Since "cossart" is the space
// that keeps the original data, carry that saved identity over to it so
// nobody has to re-pick their name after this update.
(function migrateLegacyWhoami(){
  try{
    if(!localStorage.getItem('meds_whoami_id__cossart') && localStorage.getItem('meds_whoami_id')){
      localStorage.setItem('meds_whoami_id__cossart', localStorage.getItem('meds_whoami_id'));
    }
  }catch(e){}
})();
const INITIAL_SPACE = localStorage.getItem('meds_space') || 'cossart';

const state = {
  db:null,
  space: INITIAL_SPACE,
  team:[],
  teamById:{},
  whoami: localStorage.getItem('meds_whoami_id__'+INITIAL_SPACE) || '',
  openOrders:[],          // every order currently open (several weeks can be open at once)
  currentOrderId:null,    // which one is shown in the "Current order" tab
  currentOrder:null,      // convenience: openOrders.find(o=>o.id===currentOrderId)
  currentEntries:{},
  entriesUnsub:null,
  teamUnsub:null,
  ordersUnsub:null,
  activeAgeGroup: AGE_GROUPS[0].key,
  // "pending write" timestamps let a background poll (see POLL_MS below) avoid clobbering an
  // edit the user just made but that the Google Sheet hasn't caught up to reflect yet — this is
  // what used to make a value you just typed flicker away and reappear a few seconds later.
  entryPendingTs:{},   // localKey ("group__member") -> ms of our last local write
  orderPendingTs:{},    // orderId -> ms of our last local write
};

/* ----------------------------- utilities ----------------------------- */
function escapeHtml(s){ return String(s==null?'':s).replace(/[&<>"']/g, c=>({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }
function escapeAttr(s){ return escapeHtml(s); }
function slugify(s){
  return String(s).normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'') || 'member';
}
function sanitizeFilename(s){ return String(s).normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-zA-Z0-9 _-]/g,'').trim().replace(/\s+/g,'_'); }
function addDays(d,n){ const r=new Date(d); r.setDate(r.getDate()+n); return r; }
function mondayOfWeek(d){
  const r = new Date(d); r.setHours(0,0,0,0);
  const day = r.getDay(); // 0=sun..6=sat
  const diff = day===0 ? -6 : 1-day;
  return addDays(r, diff);
}
function formatDateFR(d){ return String(d.getDate()).padStart(2,'0')+'/'+String(d.getMonth()+1).padStart(2,'0')+'/'+d.getFullYear(); }
function formatDateShort(startISO, dayKey){
  if(!startISO) return '';
  const d = new Date(startISO+'T00:00:00');
  d.setDate(d.getDate()+(DAY_OFFSET[dayKey]||0));
  return String(d.getDate()).padStart(2,'0')+'/'+String(d.getMonth()+1).padStart(2,'0');
}
function formatTS(ts){ if(!ts) return '—'; const d=new Date(ts); return formatDateFR(d)+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0'); }
function fmtNum(v){
  if(v===null || v===undefined) return 'x';
  const r = Math.round(v*100)/100;
  return (Number.isInteger(r) ? r : r.toFixed(2).replace(/0+$/,'').replace(/\.$/,'')).toString();
}
// Filename/label tag for a week, e.g. "15-12-2026_au_21-12-2026" — always built from the
// order's own startDate so it adapts to whichever week the order was actually made for.
function weekFileTag(order){
  if(!order || !order.startDate) return sanitizeFilename(order && order.label || 'order');
  const start = new Date(order.startDate+'T00:00:00');
  const end = addDays(start,6);
  return formatDateFR(start).replace(/\//g,'-') + '_au_' + formatDateFR(end).replace(/\//g,'-');
}
function toast(msg, type){
  const root = document.getElementById('toast-root');
  const t = document.createElement('div');
  t.className = 'toast' + (type==='error' ? ' toast-error' : '');
  t.textContent = msg;
  root.appendChild(t);
  requestAnimationFrame(()=> t.classList.add('show'));
  setTimeout(()=>{ t.classList.remove('show'); setTimeout(()=> t.remove(), 300); }, 3800);
}
function setConnStatus(ok, text){
  const el = document.getElementById('connStatus');
  el.textContent = text;
  el.className = 'conn-status ' + (ok===true ? 'conn-ok' : ok===false ? 'conn-bad' : 'conn-unknown');
}

/* ----------------------------- team space helpers ----------------------------- */
function currentSpace(){ return TEAM_SPACES.find(s=>s.key===state.space) || TEAM_SPACES[0]; }
// Every collection name goes through this so each space reads/writes its own,
// separate set of sheets — this is the entire mechanism keeping the two teams apart.
function col(name){ return currentSpace().prefix + name; }

/* ----------------------------- db bootstrap -----------------------------
   No Claude account and no Claude artifact sandbox here: this page is a plain
   static site, and its "database" is a Google Sheet behind a small Google Apps
   Script Web App (see APPS_SCRIPT_URL in config.js). Nobody needs to sign in
   to anything to use the app — the Apps Script endpoint is deployed to run
   "as me / accessible to anyone". Updates are picked up by polling every few
   seconds rather than a live push, which is plenty for a weekly order form. */
const POLL_MS = 4000;

function makeRestDb(baseUrl){
  async function apiGet(params){
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(baseUrl + '?' + qs, { method:'GET' });
    if(!res.ok) throw new Error('HTTP '+res.status);
    const json = await res.json();
    if(!json.ok) throw new Error(json.error || 'Server error');
    return json;
  }
  async function apiPost(body){
    // text/plain avoids a CORS preflight that Apps Script web apps don't handle.
    const res = await fetch(baseUrl, { method:'POST', headers:{'Content-Type':'text/plain;charset=utf-8'}, body: JSON.stringify(body) });
    if(!res.ok) throw new Error('HTTP '+res.status);
    const json = await res.json();
    if(!json.ok) throw new Error(json.error || 'Server error');
    return json;
  }
  function snap(id, exists, data, updatedAt){
    return { id, exists: !!exists, data: ()=> data, updatedAt };
  }
  function docRef(path){
    const i = path.indexOf('/');
    const collection = path.slice(0,i), id = path.slice(i+1);
    return {
      async get(){
        const r = await apiGet({ action:'get', path });
        return snap(id, r.exists, r.data, r.updatedAt);
      },
      async set(data, opts){
        const merge = !!(opts && opts.merge);
        return apiPost({ action:'set', collection, id, data, merge });
      },
      async delete(){
        return apiPost({ action:'delete', collection, id });
      },
      onSnapshot(cb, errCb){
        let stopped = false;
        const self = this;
        (async function poll(){
          if(stopped) return;
          try{ cb(await self.get()); }catch(e){ if(errCb) errCb(e); }
          if(!stopped) setTimeout(poll, POLL_MS);
        })();
        return ()=>{ stopped = true; };
      }
    };
  }
  function collectionRef(path, filters, order, lim){
    filters = filters || [];
    const self = {
      where(field, op, value){ return collectionRef(path, filters.concat([{field,op,value}]), order, lim); },
      orderBy(field, dir){ return collectionRef(path, filters, { field, dir: dir || 'asc' }, lim); },
      limit(n){ return collectionRef(path, filters, order, n); },
      doc(id){ return docRef(path+'/'+id); },
      async get(){
        const params = { action:'query', collection: path };
        if(filters.length) params.where = JSON.stringify(filters);
        if(order){ params.orderBy = order.field; params.orderDir = order.dir; }
        if(lim) params.limit = String(lim);
        const r = await apiGet(params);
        return { docs: r.docs.map(d=> snap(d.id, true, d.data, d.updatedAt)) };
      },
      onSnapshot(cb, errCb){
        let stopped = false;
        (async function poll(){
          if(stopped) return;
          try{ cb(await self.get()); }catch(e){ if(errCb) errCb(e); }
          if(!stopped) setTimeout(poll, POLL_MS);
        })();
        return ()=>{ stopped = true; };
      }
    };
    return self;
  }
  return { doc: p=>docRef(p), collection: p=>collectionRef(p) };
}

async function initDb(){
  const url = (window.APPS_SCRIPT_URL || '').trim();
  if(!url || url.indexOf('PASTE_HERE')!==-1 || url.indexOf('COLLEZ_ICI')!==-1){
    setConnStatus(false, 'Not configured (see config.js)');
    toast('config.js: paste your Google Apps Script Web App URL', 'error');
    return null;
  }
  try{
    state.db = makeRestDb(url);
    // sanity ping
    await state.db.collection(col('team')).get();
    setConnStatus(true, 'Connected');
    return state.db;
  }catch(e){
    console.error(e);
    setConnStatus(false, "Can't reach the server");
    toast("Can't reach the Google Sheet — check the URL in config.js and its deployment", 'error');
    return null;
  }
}

function subscribeTeam(){
  if(typeof state.teamUnsub==='function'){ try{ state.teamUnsub(); }catch(e){} state.teamUnsub=null; }
  const spaceAtSubscribe = state.space;
  try{
    state.teamUnsub = state.db.collection(col('team')).onSnapshot(snap=>{
      if(state.space!==spaceAtSubscribe) return; // stale response from a space we've since left
      const docs = (snap && snap.docs) || [];
      const list = docs.map(d=>({ id:d.id, ...d.data() }))
        .sort((a,b)=> (a.order ?? 0) - (b.order ?? 0) || (a.name||'').localeCompare(b.name||''));
      const json = JSON.stringify(list);
      if(json === state.__teamJson) return; // nothing actually changed — skip the re-render
      state.__teamJson = json;
      state.team = list;
      state.teamById = {};
      state.team.forEach(m=> state.teamById[m.id] = m);
      renderWhoamiSelect();
      renderTeamView();
      renderCurrentView();
    }, err=>{ console.error(err); toast("Couldn't load the team", 'error'); });
  }catch(e){ console.error(e); }
}

function subscribeOpenOrders(){
  if(typeof state.ordersUnsub==='function'){ try{ state.ordersUnsub(); }catch(e){} state.ordersUnsub=null; }
  const spaceAtSubscribe = state.space;
  try{
    state.ordersUnsub = state.db.collection(col('orders')).where('status','==','open').onSnapshot(snap=>{
      if(state.space!==spaceAtSubscribe) return; // stale response from a space we've since left
      const docs = (snap && snap.docs) || [];
      let list = docs.map(d=>({ id:d.id, ...d.data() }));
      // Don't let a slightly-stale poll overwrite an order field we just wrote locally
      // (e.g. the Early Experiments checkboxes or the isoflurane count) — keep our own
      // fresher copy until the sheet reports an updatedAt at least as recent as ours.
      list = list.map(o=>{
        const pendingTs = state.orderPendingTs[o.id];
        if(pendingTs){
          if(!o.updatedAt || o.updatedAt < pendingTs){
            const local = state.openOrders.find(x=>x.id===o.id);
            if(local) return local;
          } else {
            delete state.orderPendingTs[o.id];
          }
        }
        return o;
      });
      list.sort((a,b)=> (a.startDate||'').localeCompare(b.startDate||'') || (a.createdAt||0)-(b.createdAt||0));

      const json = JSON.stringify(list);
      if(json === state.__openOrdersJson){ return; } // nothing changed — skip the re-render entirely
      state.__openOrdersJson = json;
      state.openOrders = list;

      if(!state.currentOrderId || !list.some(o=>o.id===state.currentOrderId)){
        state.currentOrderId = list.length ? list[0].id : null;
      }
      const newCurrent = list.find(o=>o.id===state.currentOrderId) || null;
      const orderChanged = !state.currentOrder || !newCurrent || state.currentOrder.id !== newCurrent.id;
      state.currentOrder = newCurrent;
      if(orderChanged){
        if(newCurrent) subscribeEntries(newCurrent.id); else detachEntriesListener();
      }
      renderCurrentView();
    }, err=>{ console.error(err); toast("Couldn't load open orders", 'error'); });
  }catch(e){ console.error(e); }
}

function subscribeEntries(orderId){
  detachEntriesListener();
  try{
    state.entriesUnsub = state.db.collection(col('entries')).where('orderId','==',orderId).onSnapshot(snap=>{
      // Ignore a response that arrives after we've already switched to a different order (or a
      // different team space, which resets currentOrder too) — without this, a reply that was
      // already in flight when we switched could silently overwrite the newer screen with stale data.
      if(!state.currentOrder || state.currentOrder.id!==orderId) return;
      const map = {};
      ((snap && snap.docs) || []).forEach(d=>{
        const data = d.data();
        const key = data.ageGroupKey+'__'+data.memberId;
        const pendingTs = state.entryPendingTs[key];
        if(pendingTs){
          if(!data.updatedAt || data.updatedAt < pendingTs){
            // our local edit is fresher than what this poll just returned — keep it
            map[key] = state.currentEntries[key] || data;
            return;
          }
          delete state.entryPendingTs[key]; // the sheet has caught up
        }
        map[key] = data;
      });
      const json = JSON.stringify(map);
      if(json === state.__entriesJson) return; // nothing changed for this order — skip re-render
      state.__entriesJson = json;
      state.currentEntries = map;
      renderGridHost();
    }, err=>{ console.error(err); });
  }catch(e){ console.error(e); }
}
function detachEntriesListener(){
  if(typeof state.entriesUnsub === 'function'){ try{ state.entriesUnsub(); }catch(e){} }
  state.entriesUnsub = null;
  state.currentEntries = {};
  state.entryPendingTs = {};
  state.__entriesJson = null;
}

/* ----------------------------- identity / permissions ----------------------------- */
function isResponsable(){
  const m = state.teamById[state.whoami];
  return !!(m && m.responsable);
}
function teamHasNoResponsable(){
  return state.team.length>0 && !state.team.some(m=>m.responsable);
}
function canManage(){
  return !!state.whoami && (isResponsable() || teamHasNoResponsable());
}
function canEditOrder(){
  return !!(state.currentOrder && state.currentOrder.status==='open' && state.whoami);
}

/* ----------------------------- whoami UI ----------------------------- */
function renderWhoamiSelect(){
  const sel = document.getElementById('whoamiSelect');
  const activeMembers = state.team.filter(m=>m.active);
  sel.innerHTML = '<option value="">— choose your name —</option>' +
    activeMembers.map(m=>`<option value="${escapeAttr(m.id)}">${escapeHtml(m.name)}${m.responsable?' 🔑':''}</option>`).join('');
  if(state.whoami && state.teamById[state.whoami] && state.teamById[state.whoami].active){
    sel.value = state.whoami;
  } else {
    if(state.whoami) { state.whoami=''; localStorage.removeItem('meds_whoami_id__'+state.space); }
    sel.value = '';
  }
  updateWhoamiBadge();
}
function updateWhoamiBadge(){
  const badge = document.getElementById('whoamiBadge');
  if(isResponsable()){ badge.textContent = 'Manager'; badge.classList.remove('badge-hidden'); }
  else { badge.classList.add('badge-hidden'); }
}
function commitWhoami(id){
  state.whoami = id;
  const lsKey = 'meds_whoami_id__'+state.space;
  if(id) localStorage.setItem(lsKey, id); else localStorage.removeItem(lsKey);
  document.getElementById('whoamiSelect').value = id;
  updateWhoamiBadge();
  renderCurrentView();
}

function switchSpace(key){
  if(key===state.space || !TEAM_SPACES.some(s=>s.key===key)) return;
  state.space = key;
  localStorage.setItem('meds_space', key);
  // Everything below is space-scoped: wipe it so nothing from the previous space lingers on
  // screen even for a moment, then let the fresh polls for the new space repopulate it.
  state.team = []; state.teamById = {}; state.__teamJson = null;
  state.whoami = localStorage.getItem('meds_whoami_id__'+key) || '';
  state.openOrders = []; state.currentOrderId = null; state.currentOrder = null; state.__openOrdersJson = null;
  state.orderPendingTs = {};
  detachEntriesListener();
  renderSpaceBar();
  renderWhoamiSelect();
  renderTeamView();
  renderCurrentView();
  if(document.getElementById('view-archive').classList.contains('active')) loadArchive();
  subscribeTeam();
  subscribeOpenOrders();
}

function renderSpaceBar(){
  document.querySelectorAll('.space-btn').forEach(b=>{
    b.classList.toggle('active', b.dataset.space===state.space);
  });
}

/* ----------------------------- main tabs ----------------------------- */
function wireStaticUI(){
  const vTag = document.getElementById('appVersion');
  if(vTag) vTag.textContent = 'v' + APP_VERSION;

  document.querySelectorAll('.space-btn').forEach(b=>{
    b.addEventListener('click', ()=> switchSpace(b.dataset.space));
  });
  renderSpaceBar();

  document.querySelectorAll('.tab-btn').forEach(b=>{
    b.addEventListener('click', ()=>{
      document.querySelectorAll('.tab-btn').forEach(x=>x.classList.remove('active'));
      b.classList.add('active');
      const view = b.dataset.view;
      document.querySelectorAll('.view').forEach(v=>v.classList.remove('active'));
      document.getElementById('view-'+view).classList.add('active');
      if(view==='archive') loadArchive();
    });
  });

  // Picking a name that is already flagged "Manager" requires the PIN, exactly like granting
  // the role does — otherwise anyone could simply pick a manager's name from the list and get
  // their privileges for free. A regular (non-manager) name needs no code.
  document.getElementById('whoamiSelect').addEventListener('change', (e)=>{
    const newId = e.target.value;
    const previousId = state.whoami;
    const member = state.teamById[newId];
    if(member && member.responsable){
      e.target.value = previousId; // revert visually until the PIN is confirmed
      showPinPrompt('PIN code required to identify as ' + member.name + ' (Manager of ' + currentSpace().label + '):', ()=> commitWhoami(newId));
      return;
    }
    commitWhoami(newId);
  });

  document.getElementById('btnCreateOrder').addEventListener('click', onCreateOrderClick);
  document.getElementById('btnCreateOrderInline').addEventListener('click', onCreateOrderClick);
  document.getElementById('btnCloseOrder').addEventListener('click', onCloseOrderClick);
  document.getElementById('btnDownloadWorking').addEventListener('click', ()=>{ if(state.currentOrder) exportWorkingPDF(state.currentOrder); });
  document.getElementById('orderSwitcher').addEventListener('change', (e)=> switchToOrder(e.target.value));

  document.getElementById('addMemberForm').addEventListener('submit', async (e)=>{
    e.preventDefault();
    const input = document.getElementById('newMemberName');
    const name = input.value.trim();
    if(!name) return;
    const id = slugify(name) + '-' + Math.random().toString(36).slice(2,6);
    try{
      await state.db.doc(col('team')+'/'+id).set({ name, active:true, responsable:false, order: Date.now(), createdAt: Date.now() });
      input.value = '';
      toast('Added to the team');
    }catch(err){ console.error(err); toast('Error while adding', 'error'); }
  });

  document.getElementById('modalClose').addEventListener('click', closeModal);
  document.querySelector('.modal-backdrop').addEventListener('click', closeModal);
  document.getElementById('dialogBackdrop').addEventListener('click', hideDialog);
  document.getElementById('btnChangePin').addEventListener('click', onChangePinClick);

  wireGridScrollFix();
}

/* ----------------------------------------------------------------------
   Horizontal scrolling for the wide tables (.grid-wrap).
   The tables are re-rendered (innerHTML) often, so instead of re-binding
   listeners on every render we use one delegated wheel handler for the
   whole page, plus a tiny observer that flags which tables actually
   overflow (so a soft shadow hints "there's more to see this way →").
   This also lets a normal vertical mouse wheel scroll the table
   sideways, which is the main thing people expect and complain is
   "broken" when only Shift+wheel or a trackpad swipe would do it.
------------------------------------------------------------------------ */
function wireGridScrollFix(){
  document.addEventListener('wheel', (e)=>{
    const wrap = e.target.closest && e.target.closest('.grid-wrap');
    if(!wrap) return;
    if(wrap.scrollWidth <= wrap.clientWidth + 1) return; // nothing to scroll
    if(Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return; // already a horizontal gesture, let the browser handle it
    wrap.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive:false });

  const refreshOverflowHints = ()=>{
    document.querySelectorAll('.grid-wrap').forEach(wrap=>{
      wrap.classList.toggle('has-overflow', wrap.scrollWidth > wrap.clientWidth + 1);
    });
  };
  window.addEventListener('resize', refreshOverflowHints);
  new MutationObserver(()=>{ requestAnimationFrame(refreshOverflowHints); })
    .observe(document.body, { childList:true, subtree:true });
  refreshOverflowHints();
}
function closeModal(){ document.getElementById('modalRoot').classList.add('hidden'); }

/* ----------------------------- dialogs (confirm / PIN) -----------------------------
   Artifacts run in a sandboxed frame where window.alert/confirm/prompt are refused,
   so every confirmation and PIN entry uses this small custom dialog instead. */

function showDialog(html, onMount){
  document.getElementById('dialogContent').innerHTML = html;
  document.getElementById('dialogRoot').classList.remove('hidden');
  if(onMount) onMount();
}
function hideDialog(){
  document.getElementById('dialogRoot').classList.add('hidden');
  document.getElementById('dialogContent').innerHTML = '';
}

function showConfirm(message, onYes){
  showDialog(`
    <p style="margin:0 0 16px 0;">${escapeHtml(message)}</p>
    <div class="dialog-actions">
      <button class="btn" id="dlgCancel">Cancel</button>
      <button class="btn btn-danger" id="dlgYes">Confirm</button>
    </div>
  `, ()=>{
    document.getElementById('dlgCancel').onclick = hideDialog;
    document.getElementById('dlgYes').onclick = ()=>{ hideDialog(); onYes(); };
  });
}

async function getStoredPin(){
  try{
    const snap = await state.db.doc(col('settings')+'/access').get();
    if(snap && snap.exists && snap.data().pin) return String(snap.data().pin);
  }catch(e){ console.error(e); }
  // No PIN saved yet for this space: each space gets its own distinct default, so the
  // Bugeon space never shares a PIN with Cossart just because neither has been changed yet.
  return DEFAULT_PIN_BY_SPACE[state.space] || '2026';
}

function showPinPrompt(message, onCorrect){
  showDialog(`
    <p style="margin:0 0 10px 0;">${escapeHtml(message)}</p>
    <input id="dlgPinInput" type="password" inputmode="numeric" autocomplete="off" placeholder="PIN code" maxlength="12">
    <div class="dialog-actions">
      <button class="btn" id="dlgPinCancel">Cancel</button>
      <button class="btn btn-primary" id="dlgPinOk">Confirm</button>
    </div>
  `, ()=>{
    const inp = document.getElementById('dlgPinInput');
    inp.focus();
    async function attempt(){
      const val = inp.value.trim();
      const pin = await getStoredPin();
      if(val && val===pin){ hideDialog(); onCorrect(); }
      else { toast('Incorrect code', 'error'); inp.value=''; inp.focus(); }
    }
    document.getElementById('dlgPinOk').onclick = attempt;
    document.getElementById('dlgPinCancel').onclick = hideDialog;
    inp.addEventListener('keydown', e=>{ if(e.key==='Enter') attempt(); });
  });
}

function onChangePinClick(){
  showPinPrompt('Current PIN code for ' + currentSpace().label + ', to change it:', ()=>{
    showDialog(`
      <p style="margin:0 0 10px 0;">New PIN code for ${escapeHtml(currentSpace().label)} (4 digits or more):</p>
      <input id="dlgNewPin1" type="password" inputmode="numeric" autocomplete="off" placeholder="New code" maxlength="12">
      <input id="dlgNewPin2" type="password" inputmode="numeric" autocomplete="off" placeholder="Confirm new code" maxlength="12">
      <div class="dialog-actions">
        <button class="btn" id="dlgNewPinCancel">Cancel</button>
        <button class="btn btn-primary" id="dlgNewPinOk">Save</button>
      </div>
    `, ()=>{
      document.getElementById('dlgNewPin1').focus();
      document.getElementById('dlgNewPinCancel').onclick = hideDialog;
      document.getElementById('dlgNewPinOk').onclick = async ()=>{
        const p1 = document.getElementById('dlgNewPin1').value.trim();
        const p2 = document.getElementById('dlgNewPin2').value.trim();
        if(p1.length<4){ toast('The code must be at least 4 characters', 'error'); return; }
        if(p1!==p2){ toast("The two codes don't match", 'error'); return; }
        try{
          await state.db.doc(col('settings')+'/access').set({ pin:p1, updatedAt: Date.now() }, { merge:true });
          hideDialog();
          toast('PIN code updated');
        }catch(e){ console.error(e); toast('Error while saving the code', 'error'); }
      };
    });
  });
}

function onCreateOrderClick(){
  const todayIso = new Date().toISOString().slice(0,10);
  showDialog(`
    <p style="margin:0 0 10px 0;">Pick any day in the week you want to create an order for — it will run Monday to Sunday that week.</p>
    <input id="dlgOrderDate" type="date" value="${todayIso}" style="width:100%;padding:9px 10px;border:1px solid var(--border-strong);border-radius:8px;background:var(--panel-alt);color:var(--ink);margin-bottom:10px;font-size:14px;">
    <div class="dialog-actions">
      <button class="btn" id="dlgOrderCancel">Cancel</button>
      <button class="btn btn-primary" id="dlgOrderOk">Create</button>
    </div>
  `, ()=>{
    const inp = document.getElementById('dlgOrderDate');
    inp.focus();
    document.getElementById('dlgOrderCancel').onclick = hideDialog;
    document.getElementById('dlgOrderOk').onclick = ()=>{
      if(!inp.value) return;
      const picked = new Date(inp.value+'T00:00:00');
      hideDialog();
      createOrder(picked);
    };
  });
}

/* ----------------------------- team view ----------------------------- */
function renderTeamView(){
  const label = document.getElementById('activeSpaceLabel');
  if(label) label.textContent = '— ' + currentSpace().label;
  const tbody = document.getElementById('teamTableBody');
  if(!state.team.length){ tbody.innerHTML = '<tr><td colspan="4" class="muted">No members yet — add the first person above.</td></tr>'; return; }
  tbody.innerHTML = state.team.map(m=>`
    <tr>
      <td class="${m.active?'':'inactive-name'}">${escapeHtml(m.name)}${m.active?'':' <span class="muted">(removed)</span>'}</td>
      <td><label class="switch"><input type="checkbox" class="toggle-active" data-id="${escapeAttr(m.id)}" ${m.active?'checked':''}><span class="slider"></span></label></td>
      <td><label class="switch"><input type="checkbox" class="toggle-resp" data-id="${escapeAttr(m.id)}" ${m.responsable?'checked':''}><span class="slider"></span></label></td>
      <td></td>
    </tr>`).join('');
  tbody.querySelectorAll('.toggle-active').forEach(cb=> cb.addEventListener('change', ()=> setMemberField(cb.dataset.id,'active',cb.checked)));
  tbody.querySelectorAll('.toggle-resp').forEach(cb=>{
    cb.addEventListener('change', ()=>{
      const id = cb.dataset.id;
      const desired = cb.checked;
      cb.checked = !desired; // revert visually until the PIN is validated; the live sync will reflect the real value
      showPinPrompt('PIN code required to change "Manager" status (' + currentSpace().label + '):', ()=>{
        setMemberField(id, 'responsable', desired);
      });
    });
  });
}
async function setMemberField(id, field, value){
  try{ await state.db.doc(col('team')+'/'+id).set({ [field]: value }, { merge:true }); }
  catch(e){ console.error(e); toast('Update error', 'error'); }
}

/* ----------------------------- current order view ----------------------------- */
function buildOrderSub(order){
  const parts = [];
  if(order.createdBy) parts.push('Generated by '+order.createdBy+' on '+formatTS(order.createdAt));
  parts.push(order.status==='open' ? 'In progress' : 'Closed');
  return parts.join(' · ');
}

function switchToOrder(id){
  if(id===state.currentOrderId) return;
  state.currentOrderId = id || null;
  state.currentOrder = state.openOrders.find(o=>o.id===id) || null;
  if(state.currentOrder) subscribeEntries(state.currentOrder.id); else detachEntriesListener();
  renderCurrentView();
}

function renderOrderSwitcher(){
  const sel = document.getElementById('orderSwitcher');
  if(state.openOrders.length<=1){ sel.classList.add('hidden'); return; }
  sel.classList.remove('hidden');
  sel.innerHTML = state.openOrders.map(o=>`<option value="${escapeAttr(o.id)}">${escapeHtml(o.label||o.id)}</option>`).join('');
  sel.value = state.currentOrderId || '';
}

function renderCurrentView(){
  const noOrderPanel = document.getElementById('noOrderPanel');
  const orderPanel = document.getElementById('orderPanel');
  const can = canManage();
  document.getElementById('btnCreateOrderInline').classList.toggle('hidden', !can);

  if(!state.openOrders.length || !state.currentOrder){
    noOrderPanel.classList.remove('hidden');
    orderPanel.classList.add('hidden');
    document.getElementById('btnCreateOrder').classList.toggle('hidden', !can);
    document.getElementById('noOrderHint').textContent = !state.whoami
      ? 'Choose your name in the top right to get started.'
      : can
        ? 'You can create an order for any week.'
        : 'Waiting for a manager to generate an order.';
    return;
  }
  noOrderPanel.classList.add('hidden');
  orderPanel.classList.remove('hidden');
  renderOrderSwitcher();
  document.getElementById('orderTitle').textContent = state.currentOrder.label || 'Current order';
  document.getElementById('orderSub').textContent = buildOrderSub(state.currentOrder);
  document.getElementById('btnCloseOrder').classList.toggle('hidden', !canManage());
  renderAgeGroupTabs();
  renderGridHost();
}

function renderAgeGroupTabs(){
  const nav = document.getElementById('ageGroupTabs');
  nav.innerHTML = '';
  const tabs = AGE_GROUPS.map(g=>({key:g.key,label:g.shortLabel})).concat([{key:'__volume', label:'📊 Total volume & dilutions'}]);
  tabs.forEach(t=>{
    const b = document.createElement('button');
    b.className = 'subtab-btn' + (state.activeAgeGroup===t.key ? ' active' : '');
    b.textContent = t.label;
    b.addEventListener('click', ()=>{ state.activeAgeGroup = t.key; renderAgeGroupTabs(); renderGridHost(); });
    nav.appendChild(b);
  });
}

function visibleMembersForOrder(entriesMap){
  const em = entriesMap || state.currentEntries;
  const activeIds = new Set(state.team.filter(m=>m.active).map(m=>m.id));
  const withDataIds = new Set();
  Object.values(em).forEach(e=>{
    const hasData = e.days && Object.values(e.days).some(d=> MEDS.some(med=> (d[med]||0) > 0));
    if(hasData && e.memberId) withDataIds.add(e.memberId);
  });
  const allIds = new Set([...activeIds, ...withDataIds]);
  const list = [...allIds].map(id=>{
    if(state.teamById[id]) return state.teamById[id];
    const fallback = Object.values(em).find(e=>e.memberId===id);
    return { id, name: (fallback && fallback.memberName) || id, active:false, order:99999 };
  });
  list.sort((a,b)=> (a.order ?? 99999) - (b.order ?? 99999) || (a.name||'').localeCompare(b.name||''));
  return list;
}

// editMode: false/undefined = fully read-only (archive, modal). true = live order: every row
// COULD be edited in principle, but each row's own inputs are only enabled for the row's own
// person (highlightId) or for a manager — never for just anybody who happens to have the grid open.
function buildGridTableHTML(members, entriesMap, groupKey, editMode, highlightId){
  const group = AGE_GROUPS.find(g=>g.key===groupKey);
  const manager = editMode && isResponsable();
  let html = '<div class="grid-wrap"><table class="meds-grid"><thead><tr><th class="name-head" rowspan="2">Name</th>';
  DAYS.forEach(d=> html += `<th class="day-head" colspan="4">${d.label}</th>`);
  html += '</tr><tr>';
  DAYS.forEach(()=>{
    html += `<th class="med-head med-bupre" title="${group.bupreDil==='100'?'Buprenorphine 1/100':'Buprenorphine 1/20'}">Bupre<br>1/${group.bupreDil}</th><th class="med-head med-rymadil" title="Rymadil">Ryma-<br>dil</th><th class="med-head med-lurocaine" title="Lurocaine">Luro-<br>caine</th><th class="med-head med-domitor" title="Domitor-Zoletil">Domitor<br>Zol.</th>`;
  });
  html += '</tr></thead><tbody>';
  members.forEach(m=>{
    const key = groupKey+'__'+m.id;
    const entry = entriesMap[key];
    const isMe = highlightId && m.id===highlightId;
    const rowEditable = editMode && (manager || isMe);
    html += `<tr><td class="name-cell${isMe?' me':''}${!m.active?' inactive':''}">${escapeHtml(m.name)}${!m.active?' <span class="muted">(left)</span>':''}</td>`;
    DAYS.forEach(d=>{
      MEDS.forEach(med=>{
        const val = (entry && entry.days && entry.days[d.key] && entry.days[d.key][med]) || '';
        if(rowEditable){
          html += `<td class="med-${med}"><input type="number" min="0" step="1" inputmode="numeric" class="cell-input" data-group="${groupKey}" data-member="${escapeAttr(m.id)}" data-day="${d.key}" data-med="${med}" value="${val===0?'':val}"></td>`;
        } else {
          html += `<td class="med-${med}">${val||''}</td>`;
        }
      });
    });
    html += '</tr>';
  });
  html += '<tr class="total-row-tr"><td class="name-cell">Total animals</td>';
  DAYS.forEach(d=>{
    MEDS.forEach(med=>{
      const tot = members.reduce((s,m)=>{
        const e = entriesMap[groupKey+'__'+m.id];
        return s + ((e && e.days && e.days[d.key] && e.days[d.key][med]) || 0);
      },0);
      html += `<td class="med-${med} total-row">${tot||''}</td>`;
    });
  });
  html += '</tr></tbody></table></div>';
  return html;
}

function renderGridHost(){
  const host = document.getElementById('gridHost');
  if(!state.currentOrder){ host.innerHTML=''; return; }
  if(state.activeAgeGroup==='__volume'){
    host.innerHTML = renderVolumeTotalTabHTML();
    wireVolumeTotalTab();
    return;
  }
  const members = visibleMembersForOrder();
  const editable = canEditOrder();
  host.innerHTML = buildGridTableHTML(members, state.currentEntries, state.activeAgeGroup, editable, state.whoami);
  host.querySelectorAll('input.cell-input').forEach(inp=>{
    inp.addEventListener('change', onCellChange);
  });
  if(editable && !isResponsable()){
    host.insertAdjacentHTML('beforeend', '<p class="panel-note">Only your own row is editable here. A manager can edit every row.</p>');
  }
}

async function onCellChange(e){
  const inp = e.target;
  const group = inp.dataset.group, member = inp.dataset.member, day = inp.dataset.day, med = inp.dataset.med;
  let val = parseInt(inp.value, 10);
  if(isNaN(val) || val<0) val = 0;
  inp.value = val===0 ? '' : val; // reflect it immediately — don't wait on the network round-trip
  inp.classList.add('saving');
  try{ await writeEntryCell(group, member, day, med, val); }
  catch(err){ console.error(err); toast('Save error, please retry', 'error'); }
  finally{ inp.classList.remove('saving'); }
}

async function writeEntryCell(groupKey, memberId, day, med, val){
  if(!state.currentOrder) return;
  const orderId = state.currentOrder.id;
  const localKey = groupKey+'__'+memberId;
  const fullId = orderId+'__'+localKey;
  const existing = state.currentEntries[localKey];
  const days = existing && existing.days ? JSON.parse(JSON.stringify(existing.days)) : {};
  if(!days[day]) days[day] = { bupre:0, rymadil:0, lurocaine:0, domitor:0 };
  days[day][med] = val;
  const memberName = (state.teamById[memberId] || {}).name || (existing && existing.memberName) || '';
  const updatedAt = Date.now();
  const data = { orderId, ageGroupKey: groupKey, memberId, memberName, days, updatedAt };
  // Mark this entry as "ours, as of now" BEFORE the request goes out: if a background poll's
  // response lands while we're still waiting on this write, it must not overwrite what we just
  // typed with the (not-yet-updated) value it read a moment ago.
  state.entryPendingTs[localKey] = updatedAt;
  state.currentEntries[localKey] = { ...(existing||{}), ...data }; // optimistic local update, instantly
  await state.db.doc(col('entries')+'/'+fullId).set(data, { merge:true });
}

async function updateOrderField(orderId, partial){
  const updatedAt = Date.now();
  partial = { ...partial, updatedAt };
  state.orderPendingTs[orderId] = updatedAt;
  const idx = state.openOrders.findIndex(o=>o.id===orderId);
  if(idx>-1) Object.assign(state.openOrders[idx], partial); // optimistic, instant
  if(state.currentOrder && state.currentOrder.id===orderId) Object.assign(state.currentOrder, partial);
  await state.db.doc(col('orders')+'/'+orderId).set(partial, { merge:true });
}

/* ----------------------------- volume total tab (computed) ----------------------------- */
function computeVolumeTotals(entriesMap){
  const em = entriesMap || state.currentEntries;
  const totals = {};
  DAYS.forEach(d=> totals[d.key] = { bupre100:0, bupre20other:0, rymadil:0, lurocaine:0, domitor:0 });
  Object.values(em).forEach(entry=>{
    const group = AGE_GROUPS.find(g=>g.key===entry.ageGroupKey);
    if(!group || !entry.days) return;
    DAYS.forEach(d=>{
      const day = entry.days[d.key]; if(!day) return;
      const b = day.bupre||0, r = day.rymadil||0, l = day.lurocaine||0, dz = day.domitor||0;
      if(group.bupreDil==='100') totals[d.key].bupre100 += b*group.doses.bupre;
      else totals[d.key].bupre20other += b*group.doses.bupre;
      totals[d.key].rymadil += r*group.doses.rymadil;
      totals[d.key].lurocaine += l*group.doses.lurocaine;
      totals[d.key].domitor += dz*group.doses.domitor;
    });
  });
  const rows = {};
  DAYS.forEach(d=>{
    const t = totals[d.key];
    const bupre100Total = t.bupre100;
    const diluted1_20 = bupre100Total/5;
    const salineBupre100 = bupre100Total - diluted1_20;
    const bupre20Total = diluted1_20 + t.bupre20other;
    const stockBupre20 = bupre20Total/20;
    const salineBupre20 = bupre20Total - stockBupre20;
    const rymStock = t.rymadil/10, rymSaline = t.rymadil - rymStock;
    const luroStock = t.lurocaine/10, luroSaline = t.lurocaine - luroStock;
    const zoletilStock = t.domitor/5;
    const domitorStock = (t.domitor*1.5)/5;
    const dzSaline = t.domitor - (zoletilStock + domitorStock);
    rows[d.key] = {
      bupre100Total, diluted1_20, salineBupre100,
      bupre20Total, bupre20Other: t.bupre20other, stockBupre20, salineBupre20,
      rymTotal: t.rymadil, rymStock, rymSaline,
      luroTotal: t.lurocaine, luroStock, luroSaline,
      dzTotal: t.domitor, zoletilStock, domitorStock, dzSaline
    };
  });
  return rows;
}

function renderVolumeTotalTabHTML(){
  const rows = computeVolumeTotals();
  const editable = canEditOrder();
  let html = '<div class="grid-wrap"><table class="vol-table"><thead><tr><th></th>';
  DAYS.forEach(d=> html += `<th>${d.label}</th>`);
  html += '</tr></thead><tbody>';
  function row(cls, label, getter){
    html += `<tr class="${cls}"><td class="label-cell">${label}</td>`;
    DAYS.forEach(d=> html += `<td>${fmtNum(getter(rows[d.key]))}</td>`);
    html += '</tr>';
  }
  row('section-bupre100','TOTAL VOLUME BUPRENORPHINE 1/100 (µL)', r=>r.bupre100Total);
  row('section-bupre100','Diluted volume 1/20 (µL)', r=>r.diluted1_20);
  row('section-bupre100','Saline volume (µL)', r=>r.salineBupre100);
  html += '<tr class="spacer"><td colspan="8"></td></tr>';
  row('section-bupre20','TOTAL VOLUME BUPRENORPHINE 1/20 (µL)', r=>r.bupre20Total);
  row('section-bupre20','Stock volume (µL)', r=>r.stockBupre20);
  row('section-bupre20','Saline volume (µL)', r=>r.salineBupre20);
  html += '<tr class="spacer"><td colspan="8"></td></tr>';
  row('section-rymadil','TOTAL VOLUME RYMADIL 1/10 (µL)', r=>r.rymTotal);
  row('section-rymadil','Stock volume (µL)', r=>r.rymStock);
  row('section-rymadil','Saline volume (µL)', r=>r.rymSaline);
  html += '<tr class="spacer"><td colspan="8"></td></tr>';
  row('section-lurocaine','TOTAL VOLUME LUROCAINE 1/10 (µL)', r=>r.luroTotal);
  row('section-lurocaine','Stock volume (µL)', r=>r.luroStock);
  row('section-lurocaine','Saline volume (µL)', r=>r.luroSaline);
  html += '<tr class="spacer"><td colspan="8"></td></tr>';
  row('section-domitor','TOTAL VOLUME DOMITOR-ZOLETIL (µL)', r=>r.dzTotal);
  row('section-domitor','Zoletil stock volume (µL)', r=>r.zoletilStock);
  row('section-domitor','Domitor stock volume (µL)', r=>r.domitorStock);
  row('section-domitor','Saline volume (µL)', r=>r.dzSaline);
  html += '<tr class="spacer early-exp-spacer"><td colspan="8"></td></tr>';
  html += '<tr class="early-row early-exp-row"><td class="label-cell">EARLY EXPERIMENTS<br><span class="muted" style="font-weight:400;font-size:10.5px;">(medications needed the day before)</span></td>';
  DAYS.forEach(d=>{
    const checked = state.currentOrder.earlyExperiments && state.currentOrder.earlyExperiments[d.key] ? 'checked' : '';
    html += `<td><input type="checkbox" data-day="${d.key}" class="early-checkbox" ${checked} ${editable?'':'disabled'}></td>`;
  });
  html += '</tr></tbody></table></div>';
  html += `<div class="misc-row"><div class="misc-field"><label>Isoflurane (number of bottles)</label><input type="number" min="0" id="isofluraneInput" value="${state.currentOrder.isofluraneBottles||''}" ${editable?'':'disabled'}></div></div>`;
  return html;
}
function wireVolumeTotalTab(){
  const orderId = state.currentOrder.id;
  document.querySelectorAll('.early-checkbox').forEach(cb=>{
    cb.addEventListener('change', async ()=>{
      const ee = { ...(state.currentOrder.earlyExperiments||{}) };
      ee[cb.dataset.day] = cb.checked;
      try{ await updateOrderField(orderId, { earlyExperiments: ee }); }
      catch(e){ console.error(e); toast('Save error', 'error'); }
    });
  });
  const iso = document.getElementById('isofluraneInput');
  if(iso) iso.addEventListener('change', async ()=>{
    const v = parseInt(iso.value,10) || 0;
    try{ await updateOrderField(orderId, { isofluraneBottles: v }); }
    catch(e){ console.error(e); toast('Save error', 'error'); }
  });
}

/* ----------------------------- create / close order ----------------------------- */
async function createOrder(pickedDate){
  const monday = mondayOfWeek(pickedDate || new Date());
  const mondayIso = monday.toISOString().slice(0,10);
  if(state.openOrders.some(o=>o.startDate===mondayIso)){
    toast('An open order already exists for that week', 'error');
    return;
  }
  const label = 'Order from ' + formatDateFR(monday) + ' to ' + formatDateFR(addDays(monday,6));
  // The id always gets a fresh random suffix: an id based on the date alone would collide with
  // an earlier (even closed) order for that week and silently reuse its leftover rows in the
  // "entries" sheet, so a "new" order would start pre-filled with old data instead of from scratch.
  const id = 'order-' + mondayIso + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2,6);
  const data = {
    status:'open', label, startDate: mondayIso,
    createdAt: Date.now(), createdBy: (state.teamById[state.whoami]||{}).name || '',
    isofluraneBottles:0, earlyExperiments:{}, members:null, summaryTable:null, emmanuelleTable:null
  };
  try{
    await state.db.doc(col('orders')+'/'+id).set(data);
    state.currentOrderId = id; // switch straight to it once the next poll brings it in
    toast('New order generated');
  }catch(e){ console.error(e); toast("Couldn't create the order", 'error'); }
}

function onCloseOrderClick(){
  if(!state.currentOrder) return;
  showConfirm("Close this order? The team summary and the pharmacist's table will be generated and the order will be archived. It can't be edited after that.", closeOrder);
}

async function closeOrder(){
  const order = state.currentOrder;
  const members = visibleMembersForOrder();
  const volTotals = computeVolumeTotals();
  const summaryTable = computeSummaryTable(members, volTotals);
  const emmanuelleTable = computeEmmanuelleTable(volTotals, order);
  const patch = {
    status:'closed',
    closedAt: Date.now(),
    closedBy: (state.teamById[state.whoami]||{}).name || '',
    members: members.map(m=>({ id:m.id, name:m.name })),
    summaryTable, emmanuelleTable
  };
  try{
    await state.db.doc(col('orders')+'/'+order.id).set(patch, { merge:true });
    toast('Order closed and archived ✅');
    openGeneratedTablesModal({ ...order, ...patch }, state.currentEntries);
  }catch(e){ console.error(e); toast('Error while closing the order', 'error'); }
}

function roundRule(v){
  v = Math.round((v||0)*1000)/1000;
  if(!v || v<=0) return null; // -> 'x'
  if(v<30) return 30;
  return Math.ceil(v/10)*10;
}

function computeSummaryTable(members, volTotals){
  const usage = {};
  members.forEach(m=>{ usage[m.id]={}; DAYS.forEach(d=> usage[m.id][d.key] = {b100:false,b20:false,rym:false,luro:false,dz:false}); });
  AGE_GROUPS.forEach(group=>{
    members.forEach(m=>{
      const entry = state.currentEntries[group.key+'__'+m.id];
      if(!entry || !entry.days) return;
      DAYS.forEach(d=>{
        const day = entry.days[d.key]; if(!day) return;
        const u = usage[m.id][d.key];
        if((day.bupre||0)>0){ if(group.bupreDil==='100') u.b100=true; else u.b20=true; }
        if((day.rymadil||0)>0) u.rym=true;
        if((day.lurocaine||0)>0) u.luro=true;
        if((day.domitor||0)>0) u.dz=true;
      });
    });
  });
  const soleCols = {};
  const medKeys = ['b100','b20','rym','luro','dz'];
  DAYS.forEach(d=>{
    medKeys.forEach(mk=>{
      const usersWithX = members.filter(m=> usage[m.id][d.key][mk]);
      soleCols[d.key+'_'+mk] = usersWithX.length===1 ? usersWithX[0].id : null;
    });
  });
  return {
    members: members.map(m=>({id:m.id,name:m.name})),
    usage, soleCols,
    earlyExperiments: { ...(state.currentOrder.earlyExperiments||{}) }
  };
}

function computeEmmanuelleTable(volTotals, order){
  const out = {};
  DAYS.forEach(d=>{
    const r = volTotals[d.key];
    const row5 = r.diluted1_20;
    const otherGroupsVol = r.bupre20Other;
    const row11 = r.stockBupre20;

    let s1=null, s2=null, s3=null;
    if(row5<=0 && otherGroupsVol<=0){ s1=null; s2=null; s3=null; }
    else if(otherGroupsVol<=0){ s1=30; s2=null; s3=null; }
    else { s1=null; s2=roundRule(row5); s3=roundRule(row11); }

    const rymStock = roundRule(r.rymStock);
    const luroStock = roundRule(r.luroStock);
    const zoletilStock = roundRule(r.zoletilStock);
    const domitorStock = zoletilStock==null ? null : Math.round(zoletilStock*1.5*100)/100;

    out[d.key] = {
      bupre100_stock: s1, bupre100_saline: s1==null?null:s1*99,
      bupre_dil_stock: s2, bupre_dil_saline: s2==null?null:s2*4,
      bupre20_stock: s3, bupre20_saline: s3==null?null:s3*19,
      rymadil_stock: rymStock, rymadil_saline: rymStock==null?null:rymStock*9,
      lurocaine_stock: luroStock, lurocaine_saline: luroStock==null?null:luroStock*9,
      zoletil_stock: zoletilStock, domitor_stock: domitorStock,
      dz_saline: zoletilStock==null?null:Math.round(zoletilStock*2.5*100)/100,
      earlyExperiment: !!(order.earlyExperiments && order.earlyExperiments[d.key])
    };
  });
  return out;
}

/* ----------------------------- generated tables rendering ----------------------------- */
function renderSummaryTableHTML(order){
  const st = order.summaryTable;
  if(!st) return '<p class="muted">No data.</p>';
  const members = st.members;
  const dataCols = DAYS.length * 5; // 7 days × (Bupre1/100, Bupre1/20, Rymadil, Lurocaine, Domitor-Zoletil)
  let html = '<div class="grid-wrap"><table class="summary-grid">';
  html += '<colgroup><col style="width:150px">' + '<col style="width:34px">'.repeat(dataCols) + '</colgroup>';
  html += '<thead><tr><th class="name-head" rowspan="3">Name</th>';
  DAYS.forEach(d=> html += `<th colspan="5" class="day-start">${d.label}<br><span style="font-weight:400;font-size:10px;">${formatDateShort(order.startDate,d.key)}</span></th>`);
  html += '</tr><tr>';
  DAYS.forEach(()=>{
    html += '<th colspan="2" class="med-bupre day-start">Buprenorphine</th><th class="med-rymadil">Rymadil</th><th class="med-lurocaine">Lurocaine</th><th class="med-domitor">Domitor-Zoletil</th>';
  });
  html += '</tr><tr>';
  DAYS.forEach(()=>{
    html += '<th class="med-bupre day-start">1/100</th><th class="med-bupre">1/20</th><th class="med-rymadil">1/10</th><th class="med-lurocaine">1/10</th><th class="med-domitor">1.5/5–1/5</th>';
  });
  html += '</tr></thead><tbody>';
  members.forEach(m=>{
    html += `<tr><td class="name-cell">${escapeHtml(m.name)}</td>`;
    DAYS.forEach(d=>{
      ['b100','b20','rym','luro','dz'].forEach((mk,i)=>{
        const used = st.usage[m.id] && st.usage[m.id][d.key] && st.usage[m.id][d.key][mk];
        const sole = st.soleCols[d.key+'_'+mk]===m.id;
        html += `<td class="${i===0?'day-start ':''}${used?'x-mark':''}${used&&sole?' sole':''}">${used?'X':''}</td>`;
      });
    });
    html += '</tr>';
  });
  html += `<tr class="early-exp-spacer"><td colspan="${dataCols+1}"></td></tr>`;
  html += '<tr class="early-exp-row"><td class="name-cell">EARLY EXPERIMENTS</td>';
  DAYS.forEach(d=>{
    const v = st.earlyExperiments && st.earlyExperiments[d.key];
    html += `<td colspan="5" class="day-start ${v?'early-exp-mark':''}">${v?'X':''}</td>`;
  });
  html += '</tr></tbody></table></div><p class="muted" style="margin-top:8px;">🟡 Yellow highlight = only one person requests this medication that day (double-check). 🟣 EARLY EXPERIMENTS is set apart below, in its own color, since it needs medication the day before. A thicker line marks where each day starts.</p>';
  return html;
}

function renderEmmanuelleTableHTML(order){
  const et = order.emmanuelleTable;
  if(!et) return '<p class="muted">No data.</p>';
  function row(label, getter){
    let r = `<tr><td class="label-cell">${label}</td>`;
    DAYS.forEach(d=> r += `<td>${fmtNum(getter(et[d.key]))}</td>`);
    return r + '</tr>';
  }
  function section(color, label){ return `<tr><td colspan="8" style="text-align:left;font-weight:700;background:${color};">${label}</td></tr>`; }
  let html = '<div class="grid-wrap"><table class="emmanuelle-table"><thead><tr><th></th>';
  DAYS.forEach(d=> html += `<th>${d.label}<br><span style="font-weight:400;font-size:10px;">${formatDateShort(order.startDate,d.key)}</span></th>`);
  html += '</tr></thead><tbody>';
  html += section('var(--c-bupre)', 'BUPRENORPHINE 1/100 (µL) — if no 1/20 dilution needed');
  html += row('Diluted stock volume', r=>r.bupre100_stock);
  html += row('Saline volume', r=>r.bupre100_saline);
  html += section('#1c3144', 'BUPRENORPHINE 1/100 (µL) — to dilute to 1/20');
  html += row('Diluted stock volume 1/20', r=>r.bupre_dil_stock);
  html += row('Saline volume', r=>r.bupre_dil_saline);
  html += section('#192431', 'BUPRENORPHINE 1/20 (µL)');
  html += row('Stock volume', r=>r.bupre20_stock);
  html += row('Saline volume', r=>r.bupre20_saline);
  html += section('var(--c-rymadil)', 'RYMADIL 1/10 (µL)');
  html += row('Stock volume', r=>r.rymadil_stock);
  html += row('Saline volume', r=>r.rymadil_saline);
  html += section('var(--c-lurocaine)', 'LUROCAINE 1/10 (µL)');
  html += row('Stock volume', r=>r.lurocaine_stock);
  html += row('Saline volume', r=>r.lurocaine_saline);
  html += section('var(--c-domitor)', 'DOMITOR 1.5/5 - ZOLETIL 1/5 (µL)');
  html += row('Zoletil stock volume', r=>r.zoletil_stock);
  html += row('Domitor stock volume', r=>r.domitor_stock);
  html += row('Saline volume', r=>r.dz_saline);
  html += '<tr class="early-exp-spacer"><td colspan="8"></td></tr>';
  html += '<tr class="early-exp-row"><td class="label-cell">EARLY EXPERIMENTS</td>';
  DAYS.forEach(d=> html += `<td class="${et[d.key].earlyExperiment?'early-exp-mark':''}">${et[d.key].earlyExperiment ? 'X' : ''}</td>`);
  html += '</tr></tbody></table></div>';
  return html;
}

/* ----------------------------- modal (post-close / archive) ----------------------------- */
function openGeneratedTablesModal(order, entriesForRaw){
  const content = document.getElementById('modalContent');
  content.innerHTML = `
    <div class="modal-section">
      <h3>📋 Team summary <span class="muted" style="font-weight:400;">(Summary_table)</span> <button class="btn btn-small" id="pdfSummaryBtn">⬇ Download PDF</button></h3>
      ${renderSummaryTableHTML(order)}
    </div>
    <div class="modal-section">
      <h3>📦 Table for the pharmacist <span class="muted" style="font-weight:400;">(commande_semaine_${escapeHtml(weekFileTag(order))})</span> <button class="btn btn-small" id="pdfEmmanuelleBtn">⬇ Download PDF</button></h3>
      ${renderEmmanuelleTableHTML(order)}
    </div>
    <div class="modal-section">
      <h3>📝 Original order <span class="muted" style="font-weight:400;">(team entries)</span></h3>
      <nav class="subtabbar" id="modalGroupTabs"></nav>
      <div id="modalGridHost"><p class="muted">Loading…</p></div>
    </div>
  `;
  document.getElementById('pdfSummaryBtn').onclick = ()=> exportSummaryPDF(order);
  document.getElementById('pdfEmmanuelleBtn').onclick = ()=> exportEmmanuellePDF(order);
  document.getElementById('modalRoot').classList.remove('hidden');

  loadRawOrderGrid(order, entriesForRaw);
}

async function loadRawOrderGrid(order, entriesForRaw){
  let entriesMap = entriesForRaw;
  if(!entriesMap){
    try{
      const snap = await state.db.collection(col('entries')).where('orderId','==',order.id).get();
      entriesMap = {};
      ((snap && snap.docs) || []).forEach(d=>{
        const data = d.data();
        entriesMap[data.ageGroupKey+'__'+data.memberId] = data;
      });
    }catch(e){ console.error(e); document.getElementById('modalGridHost').innerHTML = '<p class="muted">Couldn’t load the detailed entries.</p>'; return; }
  }
  const members = (order.members && order.members.length) ? order.members.map(m=>({...m, active:true})) : visibleMembersForOrder(entriesMap);
  let activeGroup = AGE_GROUPS[0].key;
  const nav = document.getElementById('modalGroupTabs');
  function renderTabs(){
    nav.innerHTML = '';
    AGE_GROUPS.forEach(g=>{
      const b = document.createElement('button');
      b.className = 'subtab-btn' + (activeGroup===g.key ? ' active' : '');
      b.textContent = g.shortLabel;
      b.onclick = ()=>{ activeGroup=g.key; renderTabs(); renderBody(); };
      nav.appendChild(b);
    });
  }
  function renderBody(){
    document.getElementById('modalGridHost').innerHTML = buildGridTableHTML(members, entriesMap, activeGroup, false, null);
  }
  renderTabs();
  renderBody();
}

/* ----------------------------- archive ----------------------------- */
async function loadArchive(){
  const host = document.getElementById('archiveList');
  host.innerHTML = '<p class="muted">Loading…</p>';
  if(!state.db){ host.innerHTML = '<p class="muted">Connection unavailable.</p>'; return; }
  try{
    const snap = await state.db.collection(col('orders')).where('status','==','closed').orderBy('closedAt','desc').limit(200).get();
    const docs = ((snap && snap.docs) || []).map(d=>({ id:d.id, ...d.data() }));
    if(!docs.length){ host.innerHTML = '<p class="muted">No archived orders yet.</p>'; return; }
    host.innerHTML = '';
    docs.forEach(order=>{
      const item = document.createElement('div');
      item.className = 'archive-item';
      item.innerHTML = `<div><strong>${escapeHtml(order.label||order.id)}</strong><div class="meta">Closed on ${formatTS(order.closedAt)}${order.closedBy ? ' by '+escapeHtml(order.closedBy) : ''} · ${((order.members||[]).length)} people</div></div>
        <div class="archive-actions">
          <button class="btn btn-small btn-view-archive">View tables</button>
          ${canManage() ? '<button class="btn btn-small btn-danger btn-delete-archive">🗑 Delete</button>' : ''}
        </div>`;
      item.querySelector('.btn-view-archive').onclick = ()=> openGeneratedTablesModal(order, null);
      const delBtn = item.querySelector('.btn-delete-archive');
      if(delBtn) delBtn.onclick = ()=> onDeleteArchiveClick(order);
      host.appendChild(item);
    });
  }catch(e){ console.error(e); host.innerHTML = '<p class="muted">Error loading the archive.</p>'; }
}

function onDeleteArchiveClick(order){
  showConfirm(`Permanently delete the order "${order.label||order.id}"? This cannot be undone.`, ()=> deleteArchivedOrder(order));
}

async function deleteArchivedOrder(order){
  try{
    await state.db.doc(col('orders')+'/'+order.id).delete();
    try{
      const snap = await state.db.collection(col('entries')).where('orderId','==',order.id).get();
      const docs = (snap && snap.docs) || [];
      await Promise.all(docs.map(d=> state.db.doc(col('entries')+'/'+d.id).delete()));
    }catch(e){ console.error(e); } // best-effort cleanup of the order's entries; the order itself is already gone
    toast('Order deleted');
    loadArchive();
  }catch(e){ console.error(e); toast('Error while deleting the order', 'error'); }
}

/* ----------------------------- PDF export ----------------------------- */
function getJsPDF(){ return (window.jspdf && window.jspdf.jsPDF) ? window.jspdf.jsPDF : null; }

function exportSummaryPDF(order){
  const JsPDFCtor = getJsPDF();
  if(!JsPDFCtor){ toast('PDF library unavailable', 'error'); return; }
  const st = order.summaryTable;
  if(!st){ toast('Nothing to export', 'error'); return; }
  const doc = new JsPDFCtor({ orientation:'landscape', unit:'pt', format:'a3' });
  doc.setFontSize(14);
  doc.text('Team summary — ' + (order.label||''), 28, 30);
  const medKeys = ['b100','b20','rym','luro','dz'];
  const medLabels = ['Bupre 1/100','Bupre 1/20','Rymadil','Lurocaine','Domitor-Zol.'];
  const head = [['Name', ...DAYS.flatMap(d=> medLabels.map(ml=> d.label.slice(0,3)+' '+ml))]];
  const body = st.members.map(m=>{
    const r = [m.name];
    DAYS.forEach(d=>{
      medKeys.forEach(mk=>{
        const used = st.usage[m.id] && st.usage[m.id][d.key] && st.usage[m.id][d.key][mk];
        r.push(used ? 'X' : '');
      });
    });
    return r;
  });
  // Note: the EARLY EXPERIMENTS row is built from 5 *individual* cells per day (not one
  // colSpan:5 cell) on purpose. jsPDF-autoTable sometimes sizes a merged (colSpan) cell
  // slightly differently from 5 separate cells of the same declared width, which is exactly
  // what made this one row look a hair narrower/wider than the others. Using plain cells for
  // every row — all governed by the same per-column cellWidth below — guarantees every row
  // adds up to the exact same total width, with no merging math involved at all.
  const earlyRow = [{content:'EARLY EXPERIMENTS', styles:{halign:'left', fontStyle:'bold', fillColor:[53,42,74], textColor:[205,184,236]}}];
  DAYS.forEach(d=>{
    const v = st.earlyExperiments && st.earlyExperiments[d.key];
    for(let i=0;i<5;i++){
      earlyRow.push({content: (v && i===2) ? 'X' : '', styles:{halign:'center', fillColor:[53,42,74], textColor:[205,184,236], fontStyle:'bold'}});
    }
  });
  body.push(earlyRow);

  // Every data column gets the exact same width, computed so the table always fills the full
  // printable width of the page (no auto-sizing by content, no leftover blank margin on the
  // right) — this also guarantees every row (including the EARLY EXPERIMENTS colSpan row) adds
  // up to exactly the same total width.
  const margin = 24;
  const pageWidth = doc.internal.pageSize.getWidth();
  const nameW = 95;
  const dataColCount = DAYS.length*5;
  const dataW = (pageWidth - margin*2 - nameW) / dataColCount;
  const columnStyles = { 0:{ halign:'left', fontStyle:'bold', cellWidth:nameW } };
  for(let i=1;i<=dataColCount;i++) columnStyles[i] = { cellWidth: dataW };

  doc.autoTable({
    startY: 42, head, body, margin:{ left:margin, right:margin },
    styles:{ fontSize:6.5, halign:'center', cellPadding:2, valign:'middle', lineWidth:0.5, lineColor:[150,150,150] },
    headStyles:{ fillColor:[220,232,245], textColor:20, fontSize:6 },
    columnStyles,
    didParseCell: function(data){
      if(data.section==='body' && data.column.index>0 && data.row.index < st.members.length){
        const idx = data.column.index-1;
        const dayIdx = Math.floor(idx/5);
        const mk = medKeys[idx%5];
        const m = st.members[data.row.index];
        if(m && DAYS[dayIdx]){
          const used = st.usage[m.id] && st.usage[m.id][DAYS[dayIdx].key] && st.usage[m.id][DAYS[dayIdx].key][mk];
          if(used){
            data.cell.styles.textColor = [209,47,47];
            data.cell.styles.fontStyle = 'bold';
            if(st.soleCols[DAYS[dayIdx].key+'_'+mk]===m.id) data.cell.styles.fillColor = [255,224,102];
          }
        }
      }
    },
    didDrawCell: function(data){
      // A thicker vertical line at the start of each day's 5-column group, drawn over the
      // regular thin grid lines, in both the header and the body.
      const idx = data.column.index;
      if(idx>0 && (idx-1)%5===0){
        doc.setDrawColor(60,60,60);
        doc.setLineWidth(1.3);
        doc.line(data.cell.x, data.cell.y, data.cell.x, data.cell.y + data.cell.height);
      }
    }
  });
  doc.save(sanitizeFilename('Summary_table_'+(order.label||order.id))+'.pdf');
}

function exportEmmanuellePDF(order){
  const JsPDFCtor = getJsPDF();
  if(!JsPDFCtor){ toast('PDF library unavailable', 'error'); return; }
  const et = order.emmanuelleTable;
  if(!et){ toast('Nothing to export', 'error'); return; }
  const doc = new JsPDFCtor({ orientation:'landscape', unit:'pt', format:'a4' });
  doc.setFontSize(14);
  doc.text('Table for the pharmacist — ' + (order.label||''), 28, 30);
  const head = [['', ...DAYS.map(d=> d.label.slice(0,3)+' '+formatDateShort(order.startDate,d.key))]];
  const fullSpan = 8;
  function sectionRow(label, color){ return [{content:label, colSpan:fullSpan, styles:{halign:'left', fontStyle:'bold', fillColor:color}}]; }
  function dataRow(label, getter){ return [label, ...DAYS.map(d=> fmtNum(getter(et[d.key])))]; }
  const body = [];
  body.push(sectionRow('BUPRENORPHINE 1/100 (µL) — if no 1/20 dilution needed', [191,227,246]));
  body.push(dataRow('Diluted stock volume', r=>r.bupre100_stock));
  body.push(dataRow('Saline volume', r=>r.bupre100_saline));
  body.push(sectionRow('BUPRENORPHINE 1/100 (µL) — to dilute to 1/20', [215,237,248]));
  body.push(dataRow('Diluted stock volume 1/20', r=>r.bupre_dil_stock));
  body.push(dataRow('Saline volume', r=>r.bupre_dil_saline));
  body.push(sectionRow('BUPRENORPHINE 1/20 (µL)', [234,243,251]));
  body.push(dataRow('Stock volume', r=>r.bupre20_stock));
  body.push(dataRow('Saline volume', r=>r.bupre20_saline));
  body.push(sectionRow('RYMADIL 1/10 (µL)', [251,215,189]));
  body.push(dataRow('Stock volume', r=>r.rymadil_stock));
  body.push(dataRow('Saline volume', r=>r.rymadil_saline));
  body.push(sectionRow('LUROCAINE 1/10 (µL)', [185,231,220]));
  body.push(dataRow('Stock volume', r=>r.lurocaine_stock));
  body.push(dataRow('Saline volume', r=>r.lurocaine_saline));
  body.push(sectionRow('DOMITOR 1.5/5 - ZOLETIL 1/5 (µL)', [228,249,153]));
  body.push(dataRow('Zoletil stock volume', r=>r.zoletil_stock));
  body.push(dataRow('Domitor stock volume', r=>r.domitor_stock));
  body.push(dataRow('Saline volume', r=>r.dz_saline));
  const earlyColor = [53,42,74], earlyTextColor = [205,184,236];
  const earlyRow = [{content:'EARLY EXPERIMENTS', styles:{halign:'left', fontStyle:'bold', fillColor:earlyColor, textColor:earlyTextColor}}];
  DAYS.forEach(d=> earlyRow.push({content: et[d.key].earlyExperiment ? 'X' : '', styles:{halign:'center', fontStyle:'bold', fillColor:earlyColor, textColor:earlyTextColor}}));
  body.push(earlyRow);
  doc.autoTable({
    startY: 42, head, body,
    theme:'grid', // draws a visible line between every column, not just between rows
    styles:{ fontSize:8.5, halign:'center', cellPadding:3, lineWidth:0.6, lineColor:[120,120,120] },
    headStyles:{ fillColor:[220,232,245], textColor:20 },
    columnStyles:{ 0:{ halign:'left', fontStyle:'bold', cellWidth:160 } }
  });
  doc.save('commande_semaine_' + sanitizeFilename(weekFileTag(order)) + '.pdf');
}

function exportWorkingPDF(order){
  const JsPDFCtor = getJsPDF();
  if(!JsPDFCtor){ toast('PDF library unavailable', 'error'); return; }
  const members = visibleMembersForOrder();
  const entriesMap = state.currentEntries;
  const doc = new JsPDFCtor({ orientation:'landscape', unit:'pt', format:'a3' });
  AGE_GROUPS.forEach((group, gi)=>{
    if(gi>0) doc.addPage();
    doc.setFontSize(13);
    doc.text((order.label||'Order') + ' — ' + group.label, 24, 26);
    const head = [['Name', ...DAYS.flatMap(d=> [d.label.slice(0,3)+' '+(group.bupreDil==='100'?'Bupre100':'Bupre20'), d.label.slice(0,3)+' Rym', d.label.slice(0,3)+' Luro', d.label.slice(0,3)+' DZ'])]];
    const body = members.map(m=>{
      const entry = entriesMap[group.key+'__'+m.id];
      const r = [m.name];
      DAYS.forEach(d=>{
        MEDS.forEach(med=>{
          const val = (entry && entry.days && entry.days[d.key] && entry.days[d.key][med]) || '';
          r.push(val || '');
        });
      });
      return r;
    });
    doc.autoTable({
      startY: 36, head, body,
      styles:{ fontSize:6.5, halign:'center', cellPadding:2 },
      headStyles:{ fillColor:[220,232,245], textColor:20, fontSize:6 },
      columnStyles:{ 0:{ halign:'left', fontStyle:'bold', cellWidth:95 } }
    });
  });
  doc.save(sanitizeFilename('Order_'+(order.label||order.id))+'.pdf');
}

/* ----------------------------- boot ----------------------------- */
async function boot(){
  wireStaticUI();
  const db = await initDb();
  if(!db) return;
  subscribeTeam();
  subscribeOpenOrders();
}
window.addEventListener('DOMContentLoaded', boot);
