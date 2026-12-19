const { app, BrowserWindow } = require('./background-electron.cjs')
const { build } = require('esbuild')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')

async function check() {
  await app.whenReady()
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), sourcefile: 'workspace-rendering-check.tsx', loader: 'tsx', contents: `
      import React,{Profiler,useEffect} from 'react';
      import {createRoot,flushSync} from 'react-dom/profiling';
      import motionPlugin from './program/plugins/interface-motion.client';
      import layoutPlugin from './program/plugins/workspace-layout.client';
      import groupsPlugin from './program/plugins/workspace-tab-groups.client';
      import verticalPlugin from './program/plugins/vertical-tabs.client';
      import statusPlugin from './program/plugins/workspace-thread-status.client';
      import titlesPlugin from './program/plugins/conversation-titles.client';
      import {parseWorkspaceLayout} from './program/plugins/workspace-layout-state';
      const thread=id=>({id,title:id,preview:'',cwd:'/repo',createdAt:1,updatedAt:1});
      let saved={version:2,activeViewId:'tab-99',groups:Array.from({length:10},(_,index)=>({id:'group-'+index,name:'Group '+index,color:'purple',collapsed:true})),
        views:Array.from({length:100},(_,index)=>({id:'tab-'+index,name:'Chat '+index,workspace:'/repo',groupId:'group-'+Math.floor(index/10),focusedPaneId:'pane-'+index,
          root:{type:'pane',id:'pane-'+index,kind:'test',workspace:'/repo',thread:thread('thread-'+index)}}))};
      localStorage.setItem('codex-cordis.workspace-layout',JSON.stringify(saved));
      localStorage.setItem('codex-cordis.vertical-tabs',JSON.stringify({orientation:'vertical',width:232,collapsed:false}));
      const state={connected:true,session:{workspace:'/repo',permissionMode:'full'},projects:[],threads:[],skills:[],turn:{tag:'idle'},activities:[],history:{tag:'ready',entries:[]},harness:{codex:{status:'ready',models:[]},ui:{surfaces:[],contributions:[],regions:[]}}};
      const hostListeners=new Set();
      let extensions={};
      const publishExtension=(key,value)=>flushSync(()=>{
        extensions={...extensions,[key]:value};
        for(const listener of hostListeners)listener();
      });
      const host={subscribe:listener=>{hostListeners.add(listener);return()=>hostListeners.delete(listener)},
        snapshot:()=>({connectionEpoch:1,snapshot:{extensions}}),call:async(method,payload)=>{
        if(method.endsWith('.read'))return structuredClone(saved);
        if(method.endsWith('.write')){saved=parseWorkspaceLayout(payload);metrics.layoutWrites++;return null;}
      }};
      let Surface,registry,vertical,root;
      const listeners=new Set();let status={revision:0,running:[],finished:[]};
      const statusStore={snapshot:()=>status,subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener)}};
      const publish=(running,finished)=>flushSync(()=>{status={revision:status.revision+1,running,finished};for(const listener of listeners)listener()});
      const Placeholder=()=>null;
      const ui={subscribe:()=>()=>{},snapshot:()=>0,component:()=>Placeholder,renderer:()=>undefined,contributionRenderer:()=>undefined,
        overlays:{open:()=>{},close:()=>{}},registerSurface:(_owner,_id,component)=>{Surface=component},registerSettingsPage:()=>{},
        registerStyle:(owner,id,css)=>owner.effect(()=>{const element=document.createElement('style');element.dataset.pluginStyle=id;element.textContent=css;document.head.append(element);return()=>element.remove()})};
      const ctx={provide:(name,value)=>{if(name==='clientVerticalTabs')vertical=value;else registry=value},clientUi:ui,clientHost:host,
        clientSession:{snapshot:()=>state,subscribe:()=>()=>{}},clientThreadStatus:statusStore,
        clientSessionRouter:{setActive:()=>{},clearActive:()=>{}},clientSessionFactory:{create:()=>{throw new Error('Unexpected chat creation')}}};
      const cleanups=[];const owner=()=>({...ctx,clientWorkspaceLayout:registry,effect:fn=>{const cleanup=fn();cleanups.push(cleanup);return cleanup}});
      layoutPlugin(owner());
      let metrics;window.reset=()=>{metrics={paneRenders:0,tabCommits:0,groupCommits:0,renderMs:0,layoutWrites:0,layoutUpdates:0}};window.reset();
      const register=registry.registerTabAddon.bind(registry);
      registry.registerTabAddon=(owner,addon)=>{
        const Tab=addon.renderer,Group=addon.groupRenderer;
        return register(owner,{...addon,renderer:props=><Profiler id={'tab:'+props.workspaceId} onRender={(_id,_phase,duration)=>{metrics.tabCommits++;metrics.renderMs+=duration}}><Tab {...props}/></Profiler>,
          ...(Group?{groupRenderer:props=><Profiler id={'group:'+props.groupId} onRender={(_id,_phase,duration)=>{metrics.groupCommits++;metrics.renderMs+=duration}}><Group {...props}/></Profiler>}:{})});
      };
      groupsPlugin(owner());verticalPlugin(owner());statusPlugin(owner());titlesPlugin(owner());
      cleanups.push(registry.subscribe(()=>metrics.layoutUpdates++));
      window.mounts=0;window.disposals=0;
      const Pane=({pane})=>{metrics.paneRenders++;useEffect(()=>{window.mounts++;return()=>window.disposals++},[]);return <main><p>{pane.id}</p><textarea id={'draft-'+pane.id} defaultValue={'Draft for '+pane.id}/></main>};
      registry.registerPaneKind(owner(),{id:'test',label:'Test chat',renderer:Pane});
      root=createRoot(document.getElementById('root'));flushSync(()=>root.render(<Surface surface={{id:'workspace-layout',kind:'workspace-layout'}}/>));
      window.originalDraft=document.getElementById('draft-pane-99');originalDraft.value='Keep this message';originalDraft.focus();
      window.split=direction=>flushSync(()=>registry.splitFocused(direction,'test'));
      window.divider=()=>[...document.querySelectorAll('.workspace-view:not([hidden]) .workspace-split-divider')].at(-1);
      window.enableMotion=()=>motionPlugin(owner(),{defaultLevel:'subtle'});
      window.holdDivider=()=>{
        const animation=divider().previousElementSibling.getAnimations().find(a=>a.animationName==='alto-motion-split-unfold'||a.transitionProperty==='flex-basis');
        animation.pause();
        animation.currentTime=animation.effect.getTiming().duration*0.25;
        return dividerState();
      };
      window.dividerState=()=>{
        const handle=divider();
        const bounds=handle.getBoundingClientRect(),horizontal=handle.getAttribute('aria-orientation')==='vertical';
        const extent=horizontal?'width':'height';
        return {x:Math.round(bounds.left+bounds.width/2),y:Math.round(bounds.top+bounds.height/2),
          size:handle.previousElementSibling.getBoundingClientRect()[extent],extent:handle.parentElement.getBoundingClientRect()[extent],
          value:Number(handle.getAttribute('aria-valuenow')),dragging:document.documentElement.classList.contains('is-resizing-workspace-pane'),
          cursor:getComputedStyle(document.documentElement).cursor,...metrics};
      };
      window.probe=(kind,iterations)=>{
        window.reset();const started=performance.now();
        for(let index=0;index<iterations;index++){
          if(kind==='unrelated-extension')publishExtension('background',{revision:index});
          else if(kind==='unrelated-status')publish(['not-open-'+index],[]);
          else if(kind==='related-status')publish(index%2?[]:['thread-0'],['thread-1']);
          else if(kind==='group')flushSync(()=>document.querySelector('[data-workspace-group=group-0]').click());
          else if(kind==='select')flushSync(()=>registry.selectTab(99-index%2));
        }
        return {...metrics,elapsedMs:performance.now()-started};
      };
      window.inspect=()=>({mounts:window.mounts,disposals:window.disposals,listeners:listeners.size,
        activeTabs:registry.tabs().filter(tab=>tab.active).map(tab=>[tab.id,tab.threadIds,tab.paneKinds]),
        draft:originalDraft===document.getElementById('draft-pane-99')&&originalDraft.value==='Keep this message',focused:document.activeElement===originalDraft,
        visible:[...document.querySelectorAll('.workspace-view:not([hidden]) textarea')].map(element=>element.id),
        groupCounts:[...document.querySelector('[data-workspace-group=group-0]').querySelectorAll('.workspace-tab-group-status-count')].map(element=>element.textContent)});
      window.teardown=()=>{flushSync(()=>root.unmount());for(const cleanup of cleanups.reverse())cleanup();return {listeners:listeners.size,disposals:window.disposals}};
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    loader: { '.css': 'text' }, define: { 'process.env.NODE_ENV': '"production"' },
  })
  const css = (await Promise.all(['src/client/styles.css', 'program/plugins/ui/default.css', 'program/plugins/theme.css', 'program/plugins/thread-status.css'].map(file => fs.readFile(file, 'utf8')))).join('\n').replace(/@import[^;]+;/g, '')
  const server = http.createServer((_request, response) => response.end('<!doctype html><style>' + css + '\n#root{height:100vh}textarea{width:100%}</style><div id="root"></div>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const window = new BrowserWindow({ show: false, width: 1200, height: 760, webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false } })
  window.webContents.on('console-message', details => { if (details.level === 'error') console.error(details.message) })
  const run = code => window.webContents.executeJavaScript(code)
  const settle = () => run('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
  try {
    await window.loadURL(`http://127.0.0.1:${server.address().port}`)
    await run(bundle.outputFiles[0].text)
    await settle()
    const observations = {}
    for (const kind of ['unrelated-extension', 'unrelated-status', 'related-status', 'group', 'select']) {
      observations[kind] = await run(`probe('${kind}',30)`)
      await settle()
      if (kind !== 'select') assert.equal((await run('inspect()')).focused, true, 'Background updates retain focus in the visible draft')
    }
    const state = await run('inspect()')
    assert.equal(state.mounts, 100)
    assert.equal(state.disposals, 0)
    assert.equal(state.draft, true)
    assert.deepEqual(state.visible, ['draft-pane-98'])
    assert.deepEqual(state.activeTabs, [['tab-98', ['thread-98'], ['test']]])
    assert.deepEqual(state.groupCounts, ['1'])
    if (!process.env.ALTO_WORKSPACE_BASELINE) {
      assert.equal(observations['unrelated-extension'].layoutUpdates, 0, 'Unrelated extension snapshots do not invalidate tab names')
      assert.equal(observations['unrelated-extension'].tabCommits, 0)
      assert.equal(observations['unrelated-extension'].groupCommits, 0)
      assert.equal(observations['unrelated-status'].tabCommits, 0, 'Unrelated chat statuses do not rerender mounted tab badges')
      assert.equal(observations['unrelated-status'].groupCommits, 0, 'Unrelated chat statuses do not rerender collapsed group summaries')
      assert.ok(observations['related-status'].tabCommits <= 31, 'Only the tabs whose status changes render')
      assert.equal(observations.group.paneRenders, 0, 'Collapsing groups does not rerender unrelated mounted panes')
      assert.equal(observations.group.tabCommits, 0, 'Group visibility does not change member badges')
      assert.equal(observations.group.groupCommits, 15, 'Only the newly collapsed group mounts its summary')
      assert.ok(observations.select.paneRenders <= 60, 'Switching tabs updates only the two views whose visibility changes')
      assert.equal(observations.select.tabCommits, 58, 'Only the old and new active tabs update on 29 selection changes')
      assert.equal(observations.select.groupCommits, 0, 'Switching tabs does not disturb other collapsed groups')
    }
    console.log('Workspace rendering observations ' + JSON.stringify(observations))
    // Drag both axes, including a nested split in a narrow window. Use real
    // mouse events so previewing outside the hit area needs pointer capture.
    window.webContents.debugger.attach('1.3')
    await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await run('enableMotion()')
    for (const direction of ['horizontal', 'vertical']) {
      const horizontal = direction === 'horizontal'
      if (!horizontal) window.setContentSize(580, 720)
      const entering = await run(`split('${direction}');Promise.resolve().then(holdDivider)`)
      await settle()
      const activeTab = (await run('inspect()')).activeTabs
      assert.deepEqual(activeTab, [['tab-98', ['thread-98'], horizontal ? ['test', 'test'] : ['test', 'test', 'test']]])
      const mouse = (type, delta, point = start, clickCount = 1) => window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount,
        x: point.x + (horizontal ? delta + 3 : 0), y: point.y + (horizontal ? 0 : delta + 3),
      })
      assert.ok(entering.size > entering.extent * 0.51, 'The divider is still unfolding')
      await mouse('mousePressed', 0, entering)
      await mouse('mouseMoved', -30, entering)
      await settle()
      assert.ok(Math.abs((await run('dividerState()')).size - entering.size + 30) < 1, 'A drag takes over from the displayed entrance position')
      assert.equal(await run("divider().parentElement.hasAttribute('data-motion-split-enter')"), false)
      await run('window.dispatchEvent(new Event("blur"))')
      await mouse('mouseReleased', -30, entering)
      await settle()
      const start = await run('reset();dividerState()')
      assert.ok(Math.abs(start.size - start.extent / 2) < 1, 'Cancelling an interrupted entrance restores the saved ratio')
      await mouse('mousePressed', 0)
      for (const delta of [12, 44, 80]) {
        await mouse('mouseMoved', delta)
        await settle()
        const preview = await run('dividerState()')
        assert.ok(Math.abs(preview.size - start.size - delta) < 1, 'The divider preserves its grab offset')
        assert.equal(preview.value, Math.round(100 * (0.5 + delta / start.extent)))
        assert.equal(preview.cursor, horizontal ? 'col-resize' : 'row-resize')
        assert.deepEqual([preview.layoutWrites, preview.tabCommits, preview.paneRenders], [0, 0, 0])
      }
      await mouse('mouseReleased', 92)
      await settle()
      const end = await run('dividerState()')
      assert.deepEqual([end.dragging, end.layoutWrites], [false, 1])
      assert.ok(Math.abs(end.size - start.size - 92) < 1, 'The release position wins even between frames')
      await mouse('mousePressed', 0, end)
      await mouse('mouseMoved', -40, end)
      await settle()
      await run(horizontal ? 'window.dispatchEvent(new Event("blur"))' : 'divider().dispatchEvent(new PointerEvent("pointercancel",{pointerId:1}))')
      await mouse('mouseReleased', -40, end)
      await settle()
      const cancelled = await run('dividerState()')
      assert.deepEqual([cancelled.dragging, cancelled.layoutWrites, cancelled.size, cancelled.value], [false, 1, end.size, end.value])
      await mouse('mousePressed', 0, cancelled, 2)
      await mouse('mouseReleased', 0, cancelled, 2)
      await settle()
      assert.equal((await run('dividerState()')).value, 50, 'Double-click resets the split')
      await run('divider().previousElementSibling.getAnimations().forEach(a=>a.finish())')
      const moving = await run(`divider().dispatchEvent(new KeyboardEvent("keydown",{key:"${horizontal ? 'ArrowRight' : 'ArrowDown'}",bubbles:true}));Promise.resolve().then(holdDivider)`)
      assert.equal(moving.value, 54, 'Keyboard resize remains available after a cancelled drag')
      await mouse('mousePressed', 0, moving)
      await mouse('mouseReleased', 16, moving)
      await settle()
      assert.ok(Math.abs((await run('dividerState()')).size - moving.size - 16) < 1, 'Release takes over a keyboard resize without jumping to its target')
    }
    const { mounts } = await run('inspect()')
    assert.deepEqual(await run('teardown()'), { listeners: 0, disposals: mounts })
    console.log('Workspace rendering browser checks passed')
  } finally {
    if (window.webContents.debugger.isAttached()) window.webContents.debugger.detach()
    window.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}
check().then(() => app.quit()).catch(error => { console.error(error); app.exit(1) })
