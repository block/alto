const { app, BrowserWindow } = require('./background-electron.cjs')
const { build } = require('esbuild')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')

async function check() {
  await app.whenReady()
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), sourcefile: 'conversation-visibility.tsx', loader: 'tsx', contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {ConversationSurface} from './program/plugins/ui-surfaces.client';
      import {ScrollbackSurface} from './program/plugins/scrollback.client';

      let focused=true,visibility='visible',selected=0;
      Object.defineProperty(document,'hasFocus',{value:()=>focused});
      Object.defineProperty(document,'visibilityState',{get:()=>visibility});
      const panes=[0,1].map(index=>{
        let state={revision:0,threadId:'chat-'+index,turn:{tag:'running'},connected:true,
          projects:[],skills:[],session:{workspace:'/tmp',permissionMode:'full'},
          activities:[
            {id:'earlier',kind:'user',title:'You',content:'Read the earlier report',timestamp:''},
            {id:'report',kind:'agent',phase:'final_answer',title:'Assistant',content:'Report',timestamp:''},
            {id:'user',kind:'user',title:'You',content:'Inspect the change',timestamp:'',createdAtMs:Date.now()},
            {id:'trace',kind:'reasoning',title:'Thinking',content:'Checking pane '+index,status:'running',timestamp:''}
          ]
        };
        const listeners=new Set();
        return {visible:true,listeners,session:{snapshot:()=>state,
          subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener)},
          loadEarlierActivities:async()=>{}
        },update:(text,threadId=state.threadId,earlier=[])=>{
          state={...state,threadId,revision:state.revision+1,
            activities:[...earlier,...state.activities.map(item=>item.id==='trace'?{...item,content:text}:item)]};
          for(const listener of listeners)listener();
        }};
      });
      const ui={subscribe:()=>()=>{},snapshot:()=>0,component:()=>undefined};
      const markdownState={codeBlocks:[],fileLinks:[]};
      const markdown={subscribe:()=>()=>{},snapshot:()=>markdownState};
      const root=createRoot(document.getElementById('root'));
      let scrollback=false;
      const render=()=>root.render(<>{panes.map((pane,index)=><section data-pane={index} data-workspace-pane-id={index} hidden={!pane.visible} key={index}>
        <input aria-label={'Composer '+index} onFocus={()=>{selected=index;render()}}/>
        <ConversationSurface surface={{id:'conversation-'+index,kind:'conversation'}} session={pane.session}
          ui={ui} markdown={markdown} visible={pane.visible} showUnscopedRequests={selected===index}/>
        {scrollback && <ScrollbackSurface surface={{}} session={pane.session} paneId={String(index)} visible={pane.visible}/>}
      </section>)}</>);
      window.enableScrollback=()=>flushSync(()=>{scrollback=true;render()});
      window.focusPane=index=>flushSync(()=>document.querySelector('[data-pane="'+index+'"] input').focus());
      window.setWindowState=next=>flushSync(()=>{
        // Focusing an embedded native browser or terminal can blur the host
        // document without hiding either of the adjacent conversation panes.
        if(next.focused!==undefined){focused=next.focused;window.dispatchEvent(new Event(focused?'focus':'blur'))}
        if(next.visibility!==undefined){visibility=next.visibility;document.dispatchEvent(new Event('visibilitychange'))}
      });
      window.setPaneVisible=(index,visible)=>flushSync(()=>{panes[index].visible=visible;render()});
      window.updatePane=(index,text,threadId)=>flushSync(()=>panes[index].update(text,threadId));
      window.openLongChat=()=>flushSync(()=>panes[0].update('At the end','long-chat',
        Array.from({length:30},(_,n)=>[
          {id:'prompt-'+n,turnId:'turn-'+n,kind:'user',title:'You',content:'Question '+n,timestamp:''},
          {id:'reply-'+n,turnId:'turn-'+n,kind:'agent',phase:'final_answer',title:'Assistant',timestamp:'',
            content:('A longer answer with **several paragraphs** describing the result for question '+n+'.\\n\\n').repeat((n%3+1)*3)}
        ]).flat()
      ))
      window.observe=()=>panes.map((pane,index)=>{
        const element=document.querySelector('[data-pane="'+index+'"]');
        return {subscribers:pane.listeners.size,text:element.textContent,
          overlays:element.querySelectorAll('.activity-shimmer-sweep').length,
          animating:[...element.querySelectorAll('.activity-shimmer-sweep')].some(e=>getComputedStyle(e).animationName==='activity-shimmer-sweep')};
      });
      window.teardown=()=>flushSync(()=>root.unmount());
      flushSync(render);
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    loader: { '.css': 'text' }, define: { 'process.env.NODE_ENV': '"production"' },
  })
  const css = (await Promise.all([
    'src/client/styles.css', 'program/plugins/ui/default.css', 'program/plugins/theme.css', 'program/plugins/scrollback.css',
  ].map(file => fs.readFile(file, 'utf8')))).join('\n').replace(/@import[^;]+;/g, '')
  const server = http.createServer((_request, response) => response.end('<!doctype html><style>' + css + `
    #root{display:flex;height:600px}#root>section{display:flex;flex:1;min-width:0;flex-direction:column}
    #root>section[hidden]{display:none}
    .conversation-stage{flex:1;min-height:0}
    [data-activity-id="report"]{min-height:1500px}
  </style><main id="root"></main>`))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const win = new BrowserWindow({ show: false, width: 1100, height: 700, webPreferences: {
    offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false,
  } })
  const run = code => win.webContents.executeJavaScript(code)
  const frames = () => run('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
  const until = async expression => {
    for (let i = 0; i < 100; i++) {
      if (await run(expression)) return
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('Timed out: ' + expression)
  }
  try {
    await win.loadURL(`http://127.0.0.1:${server.address().port}`)
    await run(bundle.outputFiles[0].text)
    await run('focusPane(1)')
    await until('observe().every(pane=>pane.animating)')

    await run('setWindowState({focused:false})')
    assert.equal(await run('observe().every(pane=>pane.overlays>0 && pane.subscribers===1)'), true,
      'Both visible chats remain live when the host document loses focus')
    await run("updatePane(0,'Progress while the other pane has focus')")
    assert.match((await run('observe()'))[0].text, /Progress while the other pane has focus/)
    await until('observe().every(pane=>pane.animating)')

    await run("setPaneVisible(0,false);updatePane(0,'Progress while tab is hidden')")
    let state = await run('observe()')
    assert.equal(state[0].overlays, 0)
    assert.equal(state[0].subscribers, 0)
    assert.doesNotMatch(state[0].text, /Progress while tab is hidden/)
    assert.ok(state[1].overlays > 0, 'The remaining visible pane keeps its shimmer')

    await run("setWindowState({visibility:'hidden'});updatePane(1,'Progress while window is hidden')")
    state = await run('observe()')
    assert.ok(state.every(pane => pane.overlays === 0 && pane.subscribers === 0))
    assert.doesNotMatch(state[1].text, /Progress while window is hidden/)

    await run("setWindowState({visibility:'visible'})")
    state = await run('observe()')
    assert.equal(state[0].subscribers, 0, 'Returning to the window does not wake hidden tabs')
    assert.match(state[1].text, /Progress while window is hidden/)
    await until('observe()[1].animating')
    await run('setPaneVisible(0,true)')
    assert.match((await run('observe()'))[0].text, /Progress while tab is hidden/)
    await until('observe()[0].animating')
    await run(`
      window.feed=document.querySelector('[data-pane="0"] .conversation-feed')
      window.jump=document.querySelector('[data-pane="0"] .conversation-jump-latest')
      window.atBottom=()=>feed.scrollHeight-feed.clientHeight-feed.scrollTop<2
      window.jumpVisible=()=>jump.classList.contains('is-visible')
      window.readEarlier=()=>{
        feed.dispatchEvent(new WheelEvent('wheel',{deltaY:-100}))
        feed.scrollTop=180
      }
      void 0
    `)
    await until('feed.scrollHeight > 2*feed.clientHeight && atBottom()')
    await run('readEarlier()')
    await until('jumpVisible()')
    await run("setPaneVisible(0,false);updatePane(0,'Still streaming');setPaneVisible(0,true)")
    await frames()
    assert.equal(await run('feed.scrollTop'), 180, 'Switching tabs keeps the reading position')
    assert.ok(await run('jumpVisible()'))
    await run("document.documentElement.dataset.altoMotion='off';jump.click()")
    await frames()
    assert.ok(await run('atBottom() && !jumpVisible()'), 'Motion Off jumps immediately')
    await run("setPaneVisible(0,false);updatePane(0,'More progress');setPaneVisible(0,true)")
    await frames()
    assert.ok(await run('atBottom()'), 'A pinned pane still follows after a tab switch')

    await run('enableScrollback()')
    const firstPrompt = 'document.querySelector(\'[data-pane="0"] .scrollback-tick\')'
    await until(`!!${firstPrompt}`)
    await run(`jump.click();${firstPrompt}.click();updatePane(0,'Progress during a jump')`)
    await frames()
    assert.ok(await run('feed.scrollTop < 100 && jumpVisible()'), 'Prompt navigation wins over a pending follow')
    await run("updatePane(0,'New thread','another-chat')")
    await until('atBottom() && !jumpVisible()')
    await frames()
    await run(`
      delete document.documentElement.dataset.altoMotion
      window.arrived=false
      feed.addEventListener('scrollend',()=>{window.arrived=true},{once:true})
      feed.addEventListener('scroll',()=>{
        document.querySelector('[data-pane="0"] [data-activity-id="report"]').style.minHeight='1650px'
        updatePane(0,'Streaming during smooth navigation')
      },{once:true})
      ${firstPrompt}.click()
    `)
    await until('arrived && feed.scrollTop < 100 && jumpVisible()')
    await run("feed.dispatchEvent(new WheelEvent('wheel',{deltaY:120}));feed.scrollTop=feed.scrollHeight")
    await until('atBottom() && !jumpVisible()')
    await run("document.querySelector('[data-pane=\"0\"] [data-activity-id=\"report\"]').style.minHeight='1800px'")
    await frames()
    assert.ok(await run('atBottom()'), 'Returning to the bottom resumes following after navigation')
    await run(`
      document.documentElement.dataset.altoMotion='off'
      openLongChat()
      window.tick=n=>document.querySelector('[data-pane="0"] [aria-label="Jump to prompt '+n+'"]')
      window.promptInset=n=>feed.querySelector('[data-turn-prompt-id="prompt-'+(n-1)+'"]')?.getBoundingClientRect().top-feed.getBoundingClientRect().top
      void 0
    `)
    await until('atBottom() && !!tick(19) && !!tick(2)')
    await frames()
    await run('tick(19).click()')
    for (let i=0;i<5;i++) await frames()
    assert.ok(await run('Math.abs(promptInset(19)-20)<2'), 'A cold prompt stays aligned after older turns get their actual heights')
    await run('tick(2).click();tick(21).click()')
    for (let i=0;i<6;i++) await frames()
    assert.ok(await run('Math.abs(promptInset(21)-20)<2'), 'A pending reveal of an unmounted turn cannot override the next jump')
    await run('tick(19).click();readEarlier()')
    await frames()
    await frames()
    assert.equal(await run('feed.scrollTop'),180,'Manual navigation cancels any pending correction')
    await run('teardown()')
    console.log('Conversation visibility browser checks passed')
  } finally {
    win.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}
check().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
