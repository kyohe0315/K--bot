'use strict';

const { sign } = require('node:crypto');

const HEADERS = ['反応する言葉','返信文','返信方法','状態','一致方法','優先順','ルールID','正規表現フラグ','抽選の重み','処理名','備考'];
const MODES = new Map([["順番に送信","static"],["ランダム","random"],["重み付き抽選","weighted"],["順に表示して消す","progressive"],["まとめて表示・逆順に消す","reverse-delete"],["機能を呼び出す","delegate"]]);
const RANGE = "'自動応答'!A:K";
const NEXT_CHOICE = '\n--- 次の候補 ---\n';
const NEXT_MESSAGE = '\n--- 次の送信 ---\n';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const key = (source, flags) => JSON.stringify([source, flags]);
const array = x => Array.isArray(x) ? x : [x];
const str = v => typeof v === 'string' ? v : '';
const reEscape = s => s.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&');
function check(ok, label) { if (!ok) throw new Error(label); }
function integer(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}
function table(rows, header, maxData, label) {
  check(Array.isArray(rows) && rows.length <= maxData + 1 &&
    header.every((s,i) => rows[0]?.[i] === s), label + '-header-or-size');
  return rows.slice(1).flatMap((row,i) =>
    row.some(v => v !== '' && v !== null && v !== undefined) ? [[row, i+2]] : []);
}
function oldReplies(list) {
  const seen = new Set();
  function scan(v) {
    if (typeof v === 'string') seen.add(v);
    else if (Array.isArray(v)) v.forEach(scan);
    else if (v && typeof v === 'object') scan(v.texts ?? v.text);
  }
  list.forEach(r => scan(r.responses));
  return seen;
}
function compile(rows, legacy) {
  const allowedPatterns = new Set(legacy.map(r => key(r.pattern.source,r.pattern.flags)));
  const allowedDelegates = new Set(legacy.filter(r => r.type === 'delegate').map(r => r.id));
  const oldTexts = oldReplies(legacy);
  const ids = new Set(), priorities = new Set(), active = [];
  for (const [[term, body, mode, state, kind, priority, id, flagCell, weights, handler], row] of table(rows,HEADERS,1000,'responses')) {
    const label = 'response-row-' + row;
    const type=MODES.get(mode);
    check(typeof id === 'string' && /^[A-Za-z0-9_-]{1,50}$/.test(id) && !ids.has(id), label+'-id');
    check(integer(priority) && !priorities.has(priority), label+'-priority');
    check(['有効','無効'].includes(state) && type, label+'-state-or-type');
    ids.add(id); priorities.add(priority);
    // Disabled rows can be edited while incomplete; they never reach the dispatcher.
    if (state === '無効') continue;
    check(typeof term === 'string' && term.trim() && term.length <= 512, label+'-term');
    const flags = str(flagCell);
    let pattern;
    if (kind === '正規表現') {
      // Preserve reviewed existing expressions only. Add new literal matches in the sheet.
      check(allowedPatterns.has(key(term,flags)), label+'-new-regex-not-allowed');
      pattern = new RegExp(term, flags);
    } else {
      check(['含む','完全一致'].includes(kind) && ['', 'i'].includes(flags), label+'-kind-or-flags');
      const literal = reEscape(term);
      pattern = new RegExp(kind === '完全一致' ? '^(?:' + literal + ')$(?![\\s\\S])' : literal, flags);
    }
    if(type==='delegate') {
      check(allowedDelegates.has(handler) && !body && !weights,label+'-delegate');
      active.push({priority,entry:{pattern,type,id:handler}});continue;
    }
    check(!handler && typeof body==='string' && body.trim() && body.length<=45_000,label+'-reply');
    const grouped=['weighted','random'].includes(type);
    const alternatives=body.split(NEXT_CHOICE);
    check((grouped || alternatives.length===1) && alternatives.length<=100,label+'-choices');
    const sets=alternatives.map(a=>a.split(NEXT_MESSAGE));
    for(const messages of sets) {
      check(messages.length<=50,label+'-too-many-messages');
      for (const message of messages) {
        check(message.trim()&&message.length<=2000,label+'-invalid-message');
        // Preserve legacy mentions; a new sheet value cannot introduce a new ping.
        check(oldTexts.has(message)||!/@(?:everyone|here)\b|<@(?:[!&])?\d+>/i.test(message),label+'-new-mention');
      }
    }
    let responses;
    if(type==='weighted'){
      const w=String(weights??'').split(',').map(x=>/^\d{1,4}$/.test(x.trim())?Number(x.trim()):NaN);
      check(w.length===sets.length && w.every(n=>integer(n)&&n<=1000),label+'-weights');
      responses=sets.map((texts,i)=>({texts,weight:w[i]}));
    }else{
      check(weights===undefined||weights===null||weights==='',label+'-unused-weights');
      responses=type==='random'?sets:sets[0];
    }
    active.push({priority,entry:{pattern,type,responses}});
  }
  check(active.length>0,'no-enabled-rules');
  return active.sort((a,b)=>a.priority-b.priority).map(x=>x.entry);
}
function comparable(items) {
  return items.map(r => [
    r.pattern.source,r.pattern.flags,r.type,r.id || '',
    r.type === 'delegate' ? null :
    r.type === 'random' ? r.responses.map(array) :
    r.type === 'weighted' ? r.responses.map(g=>[g.weight || 1,g.texts ?? [g.text]]) :
    array(r.responses)
  ]);
}
function makeReader({ spreadsheetId, credential, fetcher=globalThis.fetch, now=Date.now }) {
  check(/^[A-Za-z0-9_-]{10,200}$/.test(spreadsheetId ?? ''), 'invalid-spreadsheet-id');
  check(typeof credential?.client_email==='string' && typeof credential?.private_key==='string','invalid-service-account');
  const api = new URL('https://sheets.googleapis.com/v4/spreadsheets/'+spreadsheetId+'/values:batchGet');
  api.searchParams.append('ranges',RANGE);
  api.searchParams.set('valueRenderOption','UNFORMATTED_VALUE');
  let token = null, expires = 0;
  async function getToken() {
    if(token && now()+60_000<expires) return token;
    const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
    const iat=Math.floor(now()/1000);
    const head=b64({alg:'RS256',typ:'JWT'});
    const claims=b64({iss:credential.client_email,scope:SCOPE,aud:TOKEN_URL,iat,exp:iat+900});
    const value=head+'.'+claims;
    const assertion=value+'.'+sign('RSA-SHA256',Buffer.from(value),credential.private_key).toString('base64url');
    const r=await fetcher(TOKEN_URL,{
      method:'POST', headers:{'content-type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}),
      signal:AbortSignal.timeout(9000)
    });
    check(r.ok,'oauth-http-'+r.status);
    const j=await r.json();
    check(typeof j.access_token==='string' && j.access_token && Number.isFinite(j.expires_in) && j.expires_in>0,'bad-oauth-response');
    token=j.access_token;expires=now()+j.expires_in*1000;return token;
  }
  return async function read(){
    const t=await getToken();
    const r=await fetcher(api,{headers:{authorization:'Bearer '+t},signal:AbortSignal.timeout(9000)});
    if(r.status===401) {token=null;expires=0;}
    check(r.ok,'sheets-http-'+r.status);
    const j=await r.json();
    check(j.spreadsheetId===spreadsheetId && Array.isArray(j.valueRanges) && j.valueRanges.length===1 && Array.isArray(j.valueRanges[0]?.values),'bad-sheets-response');
    return j.valueRanges[0].values;
  };
}

function manager({legacy, mode='off', read, log=console, intervalMs=120_000}) {
  let live=null, inFlight=null, timer=null, last=null;
  const reference=JSON.stringify(comparable(legacy));
  const active = ['verify','sheet'].includes(mode) && typeof read==='function';
  function refresh(){
    if(!active) return Promise.resolve({state:'off'});
    if(inFlight) return inFlight;
    inFlight=Promise.resolve().then(read).then(rows=>{
      const compiled=compile(rows,legacy);
      const same=JSON.stringify(comparable(compiled))===reference;
      const state=same?'matches-legacy':'differs-from-legacy';
      live=compiled;
      if(last!==state) log.info('[sheet-responses] '+state);
      last=state;return {state,count:compiled.length};
    }).catch(()=>{
      if(last!=='using-fallback') log.warn('[sheet-responses] refresh failed; keeping last good configuration or bundled rules');
      last='using-fallback'; return {state:last};
    }).finally(()=>{inFlight=null;});
    return inFlight;
  }
  return {
    refresh,
    getRules:()=>mode==='sheet'&&live?live:legacy,
    start(){if(!active||timer)return;void refresh();timer=setInterval(refresh,intervalMs);timer.unref?.();},
    stop(){if(timer)clearInterval(timer);timer=null;}
  };
}
function fromEnv(legacy, env=process.env, log=console) {
  const mode=env.KBOT_SHEETS_MODE || 'off';
  if(mode==='off') return manager({legacy});
  try {
    check(['verify','sheet'].includes(mode),'unsupported-mode');
    return manager({legacy,mode,log,read:makeReader({
      spreadsheetId:env.KBOT_SHEETS_ID,
      credential:JSON.parse(env.KBOT_SHEETS_SERVICE_ACCOUNT_JSON||'{}')
    })});
  } catch {
    log.warn('[sheet-responses] invalid settings; using bundled rules');
    return manager({legacy});
  }
}
module.exports={compile,comparable,makeReader,manager,fromEnv,HEADERS,NEXT_CHOICE,NEXT_MESSAGE};
