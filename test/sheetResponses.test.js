'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {generateKeyPairSync,verify:verifySignature}=require('node:crypto');
const {HEADERS,NEXT_CHOICE,NEXT_MESSAGE,compile,comparable,manager,makeReader,fromEnv}=require('../sheetResponses');
const legacy=[
  {pattern:/^Hello/i,type:'static',responses:'first'},
  {pattern:/hello/i,type:'random',responses:['second',['a','b']]},
  {pattern:/draw/,type:'weighted',responses:[{text:'A',weight:2},{texts:['B','C'],weight:1}]},
  {pattern:/play/,type:'progressive',responses:['one','two']},
  {pattern:/reverse/,type:'reverse-delete',responses:['one','two']},
  {pattern:/events/,type:'delegate',id:'existingEvent'}
];
const header=HEADERS;
const row=(term,reply,mode,priority,opts={})=>[
  term,reply,mode,opts.state??'有効',opts.kind??'正規表現',priority,'KB-'+priority,opts.flags??'',opts.weights??'',opts.handler??'',''
];
const rows=[
  header,
  row('^Hello','first','順番に送信',1,{flags:'i'}),
  row('hello','second'+NEXT_CHOICE+'a'+NEXT_MESSAGE+'b','ランダム',2,{flags:'i'}),
  row('draw','A'+NEXT_CHOICE+'B'+NEXT_MESSAGE+'C','重み付き抽選',3,{weights:'2,1'}),
  row('play','one'+NEXT_MESSAGE+'two','順に表示して消す',4),
  row('reverse','one'+NEXT_MESSAGE+'two','まとめて表示・逆順に消す',5),
  row('events','','機能を呼び出す',6,{handler:'existingEvent'})
];
const silent={info(){},warn(){}};
test('current modes, weights, multiline groups and first-match priority are preserved',()=>{
  const compiled=compile([header,...rows.slice(1).reverse()],legacy);
  assert.deepEqual(comparable(compiled),comparable(legacy));
  assert.equal(compiled.find(x=>x.pattern.test('hello again')).responses[0],'first');
});
test('literal modes escape punctuation and distinguish exact matches and newlines',()=>{
  const [exact,contains]=compile([header,
    row('a+b ?','x\nx','順番に送信',1,{kind:'完全一致'}),
    row('[link]','y','順番に送信',2,{kind:'含む'})
  ],legacy);
  assert.equal(exact.pattern.test('a+b ?'),true);
  assert.equal(exact.pattern.test('a+b ?\n'),false);
  assert.equal(exact.pattern.test('ab '),false);
  assert.equal(exact.responses[0],'x\nx');
  assert.equal(contains.pattern.test('look [link] now'),true);
  assert.equal(contains.pattern.test('l'),false);
});
test('disabled drafts are ignored and duplicate priorities rejected',()=>{
  assert.equal(compile([header,rows[1],row('','','ランダム',9,{state:'無効'})],legacy).length,1);
  assert.throws(()=>compile([header,rows[1],['draw','b','順番に送信','有効','含む',1,'other']],legacy),/priority/);
});
test('rejects invalid weights, broad pings, unreviewed regex and delegates',()=>{
  const bad=[
    [row('draw','A'+NEXT_CHOICE+'B','重み付き抽選',1,{weights:'0,2'}),/weights/],
    [row('draw','@everyone','順番に送信',1),/mention/],
    [row('newregex','A','順番に送信',1),/regex-not-allowed/],
    [row('events','','機能を呼び出す',1,{handler:'arbitrary'}),/delegate/],
    [row('draw','x'.repeat(2001),'順番に送信',1),/message/],
    [row('draw','A'+NEXT_CHOICE+'B','順番に送信',1),/choices/]
  ];
  bad.forEach(([r,e])=>assert.throws(()=>compile([header,r],legacy),e));
});
test('off/verify cannot change what Discord uses',async()=>{
  let calls=0;const read=async()=>{calls++;return [header,row('test','changed','順番に送信',1,{kind:'含む'})];};
  const off=manager({legacy,read,log:silent});assert.equal((await off.refresh()).state,'off');assert.equal(calls,0);
  const m=manager({legacy,read,mode:'verify',log:silent});
  assert.equal((await m.refresh()).state,'differs-from-legacy');assert.equal(m.getRules(),legacy);
  assert.equal(fromEnv(legacy,{KBOT_SHEETS_MODE:'sheet',KBOT_SHEETS_SERVICE_ACCOUNT_JSON:'{'},silent).getRules(),legacy);
});
test('a failed first load uses bundled data, then keeps the last validated snapshot',async()=>{
  let current=new Error('request failed');
  const read=async()=>{if(current instanceof Error)throw current;return current;};
  const m=manager({legacy,mode:'sheet',read,log:silent});
  assert.equal(m.getRules(),legacy);assert.equal((await m.refresh()).state,'using-fallback');assert.equal(m.getRules(),legacy);
  current=rows;assert.equal((await m.refresh()).state,'matches-legacy');const before=m.getRules();assert.notEqual(before,legacy);
  current=[header];assert.equal((await m.refresh()).state,'using-fallback');assert.equal(m.getRules(),before);
});
test('overlapping refreshes share one read',async()=>{
  let done;let calls=0;const read=()=>{calls++;return new Promise(r=>{done=r;});};
  const m=manager({legacy,read,mode:'verify',log:silent});
  const a=m.refresh(),b=m.refresh();assert.equal(a,b);
  await Promise.resolve();assert.equal(calls,1);done(rows);await a;
});
test('readonly Google token and one private tab, cached and fetched only over mocked HTTPS',async()=>{
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
  const spreadsheetId='abcdefghij_ZZZ';
  const credential={client_email:'unit-test@example.invalid',private_key:privateKey};
  const requests=[];const data={spreadsheetId,valueRanges:[{values:rows}]};
  const read=makeReader({spreadsheetId,credential,now:()=>1_800_000_000_000,fetcher:async(url,init)=>{
    requests.push(String(url));
    if(requests.length===1){
      assert.equal(url,'https://oauth2.googleapis.com/token');
      const parts=init.body.get('assertion').split('.');
      assert.equal(verifySignature('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),publicKey,Buffer.from(parts[2],'base64url')),true);
      assert.equal(JSON.parse(Buffer.from(parts[1],'base64url')).scope,'https://www.googleapis.com/auth/spreadsheets.readonly');
      return {ok:true,json:async()=>({access_token:'mock-token',expires_in:3600})};
    }
    assert.equal(new URL(url).searchParams.get('ranges'),"'自動応答'!A:K");
    assert.equal(init.headers.authorization,'Bearer mock-token');
    return {ok:true,json:async()=>data};
  }});
  assert.equal(await read(),rows);assert.equal(await read(),rows);assert.equal(requests.length,3);
});
