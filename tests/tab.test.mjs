import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

globalThis.Worker=class {
  postMessage({id}) { setTimeout(()=>this.onmessage({data:id}), 2); }
};
const {InstagramClient,IGStop,Cancelled,RateLimited,CheckpointRequired}=await import('../extension/lib/ig.js');
const origin='https://www.instagram.com';
const path='/explore/search/keyword/?q=%23realtorleadgeneration';
const url=origin+path;
const noReceiver='Could not establish connection. Receiving end does not exist.';

function session(initial=url, preferredUrl=url) {
  let observer;
  const events=[], storage={};
  const tab={id:28,windowId:5,url:initial,status:'complete',lastAccessed:1};
  const state={url:initial,documentId:'old',initialUrl:initial};
  const env={events,tab,state,tabs:[tab],pings:0,injects:0,actions:0};
  globalThis.chrome={
    storage:{local:{async get(k){return {[k]:storage[k]}},async set(v){Object.assign(storage,v)}}},
    webRequest:{onHeadersReceived:{addListener(fn){observer=fn},removeListener(){observer=null}}},
    declarativeNetRequest:{async updateSessionRules(){}},
    scripting:{async executeScript({files}){events.push(files[0]); if(files.includes('content.js')){env.injects++;env.missing=false}}},
    tabs:{
      async getCurrent(){return {windowId:5}},
      async get(id){if(env.closed)throw Error('No tab with id: '+id);return {...tab}},
      async query(){return env.tabs.map(t=>({...t}))},
      async update(id,opts){
        if(!opts.url)return;
        events.push(opts.url);
        tab.pendingUrl=opts.url;tab.status='loading';
        env.pending=opts.url;
        env.remaining=3;
      },
      async sendMessage(id,msg){
        if(msg.type==='ig-ping'){
          env.pings++;
          if(env.onPing)env.onPing(observer);
          if(env.missing)throw Error(noReceiver);
          if(env.pending && --env.remaining<=0){
            state.documentId='new';
            tab.url=state.url=state.initialUrl=env.redirect||env.pending;
            delete tab.pendingUrl;tab.status='complete';env.pending=null;
          }
          return {ok:true,loggedIn:true,state:{...state}};
        }
        if(msg.type==='ig-action'){
          env.actions++;
          if(env.pending)throw Error('The message port closed before a response was received.');
          if(env.actionError)throw Error(env.actionError);
          return {ok:true,state:{...state},result:state.url};
        }
        return {ok:true};
      }
    }
  };
  env.client=new InstagramClient({rapid:true,dailyBudget:20,minDelay:0,maxDelay:0},{isCancelled:()=>!!env.cancelled,log(){},preferredUrl});
  return env;
}

test('Resume #28 reads the already-open search without reloading it or losing the action',async()=>{
  const {client,events}=session();
  await client.ensureSession();
  await client.goto(path,'Search');
  assert.equal(await client.action('collectSearchResults'),url);
  assert.deepEqual(events,[]);
  await client.release();
});
test('Changing keywords waits for the new document even when paths are identical',async()=>{
  const {client,events}=session(origin+'/explore/search/keyword/?q=other');
  await client.ensureSession();
  await client.goto(path,'Search');
  assert.equal(await client.action('collectSearchResults'),url);
  assert.deepEqual(events,[url]);
});
test('A search reached by internal navigation must reload and ignore the old same-URL response',async()=>{
  const {client,events,state}=session();
  state.initialUrl=origin+'/';
  await client.ensureSession();
  await client.goto(path);
  assert.equal(await client.action('collectSearchResults'),url);
  assert.deepEqual(events,[url]);
  assert.equal(client.page.documentId,'new');
});
test('Saved search wins over an unrelated tab in the dashboard window',async()=>{
  const e=session();
  e.tab.windowId=7;
  e.tabs.unshift({id:40,windowId:5,url:origin+'/other/',lastAccessed:555});
  await e.client.ensureSession();
  assert.equal(e.client.tabId,28);
});
test('A missing listener reattaches once on a complete page, without navigation',async()=>{
  const e=session();
  e.missing=true;
  await e.client.ensureSession();
  assert.equal(e.injects,1);
  assert.deepEqual(e.events,['page-hook.js','content.js']);
});
test('Only a confirmed absent receiver can reconnect during an action',async()=>{
  const e=session();
  await e.client.ensureSession();
  e.actionError=noReceiver;e.missing=true;
  e.onPing=()=>{e.actionError=null};
  assert.equal(await e.client.action('collectSearchResults'),url);
  assert.equal(e.injects,1);
  assert.equal(e.actions,2);
  e.actionError='The message port closed before a response was received.';
  await assert.rejects(e.client.action('collectSearchResults'),IGStop);
  assert.equal(e.actions,3);
});
test('A wrong keyword redirect pauses before reading any other search',async()=>{
  const e=session(origin+'/');
  e.redirect=origin+'/explore/search/keyword/?q=wrong';
  await e.client.ensureSession();
  await assert.rejects(e.client.goto(path),/different search/);
  assert.equal(e.actions,0);
});
test('A closed tab, cancelled run, login wall and 429 all stop reconnection',async()=>{
  for(const mode of ['closed','cancelled','login','limit']){
    const e=session();
    e.missing=mode!=='login';
    e.closed=mode==='closed';
    e.cancelled=mode==='cancelled';
    e.state.loginWall=mode==='login';
    if(mode==='limit')e.onPing=observer=>observer({tabId:28,statusCode:429});
    await assert.rejects(e.client.ensureSession(),{closed:/was closed/,cancelled:Cancelled,login:CheckpointRequired,limit:RateLimited}[mode]);
    assert.equal(e.injects,0);
    assert.equal(e.actions,0);
  }
});
test('The real content script installs once, recovers from an old marker and refuses stale commands',()=>{
  const source=readFileSync(new URL('../extension/content.js',import.meta.url),'utf8');
  const handlers=[];
  const context=vm.createContext({
    window:{__igPersonaAgent:true,addEventListener(){},postMessage(){}},location:new URL(url),
    chrome:{runtime:{onMessage:{addListener(fn){handlers.push(fn)}}}},
    document:{cookie:'ds_user_id=123',body:{innerText:''}},performance:{getEntriesByType:()=>[{name:url}]},
    crypto:{randomUUID:()=>'current'}
  });
  vm.runInContext(source,context);
  vm.runInContext(source,context);
  assert.equal(handlers.length,1);
  let reply;
  handlers[0]({type:'ig-ping'},null,r=>reply=r);
  assert.equal(reply.state.documentId,'current');
  assert.equal(reply.state.initialUrl,url);
  assert.ok(reply.loggedIn);
  handlers[0]({type:'ig-action',documentId:'old',action:'readProfile'},null,r=>reply=r);
  assert.ok(reply.pageChanged);
});
