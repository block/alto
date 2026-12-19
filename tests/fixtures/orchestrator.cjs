const { app, BrowserWindow } = require('./background-electron.cjs')
const { build } = require('esbuild')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')
const path = require('node:path')

async function check() {
  await app.whenReady()
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), sourcefile: 'agents-fixture.tsx', loader: 'tsx', contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {AgentsChrome} from './program/plugins/orchestrator.client';
      import {AgentsPanelController} from './program/plugins/orchestrator-panel';
      import {SubagentProgress} from './program/plugins/orchestrator-progress.client';
      import {TurnProgressView} from './program/plugins/turn-progress.client';

      const listeners=new Set();
      const agent=(id,status,parentThreadId='parent')=>({id,threadId:id,status,parentThreadId,parentTitle:parentThreadId,
        title:id,workspace:'/repo',activity:'',result:'',createdAt:1,updatedAt:1});
      const tasks=[...Array.from({length:88},(_,i)=>agent('historical-'+i,'unknown')),
        agent('finished','done'),agent('failed','failed'),agent('stopped','stopped'),
        agent('Working on a long task title that should truncate in the narrow panel','working'),
        agent('Waiting for your reply','waiting','finished'),agent('Other chat','starting','other')];
      let monitor={revision:1,tasks};
      let state={connected:true,snapshot:{extensions:{orchestrator:monitor}}};
      const history={messages:[{id:'reply',role:'agent',text:'Done',tracesBefore:[
        {id:'child',kind:'tool',title:'Used subAgentActivity',text:''},
        {id:'command',kind:'command',title:'Ran a command',text:'git status\\n'+'file'.repeat(300)},
      ]}]};
      const host={subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn)},snapshot:()=>state,call:async()=>history};
      let overlay;
      const overlayListeners=new Set();
      const overlays={snapshot:()=>overlay,subscribe:fn=>{overlayListeners.add(fn);return()=>overlayListeners.delete(fn)},
        open:id=>{overlay=id;for(const fn of overlayListeners)fn()},close:id=>{if(overlay===id){overlay=undefined;for(const fn of overlayListeners)fn()}}};
      const ui={subscribe:()=>()=>{},snapshot:()=>0,overlays};
      const session={subscribe:()=>()=>{},snapshot:()=>({threadId:'parent'})};
      const markdownState={codeBlocks:[],fileLinks:[]};
      const markdown={subscribe:()=>()=>{},snapshot:()=>markdownState};
      const controller=new AgentsPanelController(overlays,'orchestrator-panel');
      overlays.subscribe(controller.syncOverlay);
      flushSync(()=>createRoot(document.getElementById('root')).render(<AgentsChrome {...{host,ui,session,markdown,controller}}/>));
      window.toggleShortcut=()=>flushSync(()=>controller.toggleTemporary());
      window.setMonitor=(tasks,error)=>flushSync(()=>{
        monitor={revision:monitor.revision+1,tasks,error};state={...state,snapshot:{extensions:{orchestrator:monitor}}};for(const fn of listeners)fn();
      });
      window.restoreTasks=()=>window.setMonitor(tasks);
      window.allTasks=tasks;
      window.many=Array.from({length:20},(_,i)=>({...agent('child-'+i,i%2?'waiting':'working'),createdAt:i,
        title:'Review the keyboard navigation and overflow in narrow workspace panes '+i,activity:'Checking scroll position. '.repeat(40)}));
      window.el=selector=>document.querySelector(selector);
      window.key=key=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
      window.showProgress=()=>{
        const progress={revision:1,visible:true,phase:'active',steps:[{step:'Check layout',status:'completed'}],completedSteps:1,files:[],filesChanged:0,additions:0,deletions:0};
        const pane=document.querySelector('.workspace-view');
        pane.classList.add('workspace-chat-pane');
        flushSync(()=>createRoot(pane).render(<>
          <header className="workspace-pane-header">Parent chat</header>
          <div className="workspace-pane-conversation"/>
          <SubagentProgress {...{host,ui,session,controller}} render={accessory=><TurnProgressView {...{progress,accessory}}/>}/>
          <textarea data-cordis-composer-editor="true"/>
        </>));
      };
      window.clickLabel=label=>flushSync(()=>[...document.querySelectorAll('button')].find(button=>button.textContent===label||button.getAttribute('aria-label')===label).click());
      window.observe=()=>{
        const bounds=el=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,height:r.height}};
        const panel=document.querySelector('.agents-panel');
        return {open:panel.getAttribute('aria-hidden')==='false',toggle:document.querySelector('.agents-toggle').getAttribute('aria-label'),
          rows:[...document.querySelectorAll('.agent-task-title')].map(el=>el.textContent),text:panel.textContent,
          panel:bounds(panel),close:bounds(panel.querySelector('[aria-label="Close agents"]')),header:bounds(document.querySelector('.workspace-pane-header')),
          width:innerWidth,height:innerHeight};
      };
    ` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    loader: { '.css': 'text' }, define: { 'process.env.NODE_ENV': '"production"' },
  })
  const css = (await Promise.all([
    'src/client/pane-toolbar.css', 'src/client/styles.css', 'program/plugins/ui/appearance-tokens.css', 'program/plugins/ui/controls.css', 'program/plugins/ui/surfaces.css', 'program/plugins/theme.css', 'program/plugins/ui/default.css', 'program/plugins/orchestrator.css',
    'program/plugins/turn-progress.css', 'program/plugins/orchestrator-progress.css', 'program/plugins/interface-motion.css',
  ].map(file => fs.readFile(file, 'utf8')))).join('\n').replace(/@import[^;]+;/g, '')
  const server = http.createServer((_request, response) => response.end(`<!doctype html><html data-alto-motion="subtle"><style>${css}
    body{margin:0}.shell-kernel{display:flex;flex-direction:column;height:100vh}
    .workspace-tabbar{height:52px;flex-shrink:0;display:flex;justify-content:flex-end;align-items:center;padding:0 12px}
    .workspace-pane-header{height:36px;display:flex;align-items:center;padding:0 12px}
    .workspace-chat-pane{position:absolute;bottom:20px;left:30px;width:250px;height:400px;display:flex;flex-direction:column;overflow:hidden;container:conversation-column / inline-size}
    .workspace-pane-conversation{flex:1;min-height:0}
    .workspace-chat-pane textarea{height:100px}
    </style><body><main class="shell-kernel"><header class="workspace-tabbar"><div data-ui-contribution="orchestrator-toggle"></div></header>
    <div class="workspace-views"><div class="workspace-view"><header class="workspace-pane-header">Parent chat</header><textarea aria-label="Composer"></textarea></div></div><div id="root"></div></main></body>`))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const window = new BrowserWindow({ show: false, width: 1000, height: 760, webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false } })
  const run = code => window.webContents.executeJavaScript(code)
  const settle = () => run('new Promise(resolve=>setTimeout(resolve,300))')
  try {
    await window.loadURL(`http://127.0.0.1:${server.address().port}`)
    await run(bundle.outputFiles[0].text)
    await settle()
    assert.equal((await run('observe()')).open, false)
    for (const width of [1000, 360]) {
      window.setContentSize(width, 760)
      window.webContents.sendInputEvent({ type: 'mouseMove', x: width - 1, y: 200 })
      await settle()
      const hidden = await run('observe()')
      assert.equal(hidden.open, false, 'Hovering the right edge must not open Agents')
      assert.equal(hidden.toggle, 'Agents, 3 active, needs attention')
      await run("document.querySelector('.agents-toggle').click()")
      await settle()
      const visible = await run('observe()')
      assert.equal(visible.open, true)
      assert.equal(visible.rows.length, 2, 'Only current agents in this chat belong in the list')
      assert.ok(!visible.text.includes('historical-') && !visible.text.includes('History'))
      assert.deepEqual(visible.header, hidden.header, 'Opening Agents must not change the pane header')
      for (const rect of [visible.panel, visible.close]) {
        assert.ok(rect.left >= 0 && rect.right <= width && rect.top >= visible.header.bottom && rect.bottom <= visible.height, JSON.stringify(visible))
      }
      if (process.env.ALTO_AGENTS_ARTIFACT_DIR) {
        await fs.mkdir(process.env.ALTO_AGENTS_ARTIFACT_DIR, { recursive: true })
        await fs.writeFile(path.join(process.env.ALTO_AGENTS_ARTIFACT_DIR, `agents-${width}.png`), (await window.webContents.capturePage()).toPNG())
      }
      await run("clickLabel('All chats')")
      assert.equal((await run('observe()')).rows.length, 3)
      await run("clickLabel('This chat');clickLabel('Close agents')")
      await settle()
    }
    await run('toggleShortcut()')
    await settle()
    assert.equal((await run('observe()')).open, true)
    await run("document.querySelector('.agents-panel').dispatchEvent(new PointerEvent('pointerleave'));document.querySelector('[aria-label=Composer]').focus()")
    await settle()
    assert.equal((await run('observe()')).open, true, 'Moving away must not dismiss a deliberately opened panel')
    await run("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))")
    assert.equal((await run('observe()')).open, false)
    await run("setMonitor(allTasks.filter(task=>task.status==='unknown'||task.status==='done'));document.querySelector('.agents-toggle').click()")
    await settle()
    const empty = await run('observe()')
    assert.equal(empty.toggle, 'Agents')
    assert.deepEqual(empty.rows, [])
    assert.ok(empty.text.includes('No active subagents in this chat'))
    await run("setMonitor(allTasks,'Reconnecting…')")
    const offline = await run('observe()')
    assert.equal(offline.toggle, 'Agents')
    assert.deepEqual(offline.rows, [])
    assert.ok(offline.text.includes('Agent status unavailable'))

    window.setContentSize(320,760)
    await run('setMonitor(many)')
    await settle()
    const scopeHeight = await run("el('.agents-scope').offsetHeight")
    await run("el('.agents-stop-all').focus();clickLabel('Stop agents')")
    assert.equal(await run("el('.agents-scope').offsetHeight"), scopeHeight, 'Cancel stays beside Confirm stop')
    await run("key('Escape')")
    assert.equal(await run("document.activeElement.textContent"), 'Stop agents')
    const scroll = await run(`{
      const summary=document.querySelectorAll('.agent-task-summary')[13];
      summary.click();summary.scrollIntoView({block:'center'});
      el('.agent-task[open] .agent-task-actions button').focus();
      el('.agents-scroll').scrollTop;
    }`)
    assert.ok(scroll > 0)
    assert.equal(await run("el('.agent-task[open] .agent-task-title').scrollWidth <= el('.agent-task[open] .agent-task-title').clientWidth"), true)
    await run("document.activeElement.click()")
    assert.equal(await run("document.activeElement.getAttribute('aria-label')"), 'Back to agents')
    await settle()
    assert.equal(await run("el('.agent-history-note').textContent"), 'Subagent activity')
    assert.equal(await run("el('.agent-history-traces pre') === null"), true)
    await run("el('.agent-history-trace-group > summary').click();el('.agent-history-trace-items summary').click()")
    await settle()
    assert.equal(await run("el('.agent-history-traces pre').textContent.startsWith('git status')"), true)
    assert.equal(await run("el('.agent-history-traces [aria-label=\"Copy details\"]') !== null"), true, 'Legacy history may contain a command, its output, or both')
    assert.equal(await run("el('.agent-conversation-messages').scrollWidth <= el('.agent-conversation-messages').clientWidth"), true)
    await run("setMonitor([...many].reverse());clickLabel('Back to agents')")
    assert.equal(await run("document.activeElement.textContent"), 'View history')
    assert.equal(await run("el('.agents-scroll').scrollTop"), scroll)
    assert.equal(await run("document.querySelectorAll('.agent-task')[13].open"), true)
    await run("clickLabel('Close agents');el('textarea').focus();toggleShortcut()")
    await run("key('Escape')")
    assert.equal(await run("document.activeElement.getAttribute('aria-label')"), 'Composer')

    window.setContentSize(700,760)
    await run('showProgress()')
    await settle()
    const point = await run(`{const r=el('.turn-subagents-trigger').getBoundingClientRect();({x:Math.round(r.left+8),y:Math.round(r.top+8)})}`)
    window.webContents.sendInputEvent({type:'mouseMove', ...point})
    await run("el('.turn-subagents-trigger').click()")
    await settle()
    assert.equal(await run("el('.turn-progress-details').getClientRects().length"), 0, 'Hovering the dots cannot open a second popup')
    for (const height of [100, 160]) {
      await run("el('textarea').style.height='"+height+"px'")
      await settle()
      assert.ok(await run(`{
        const pane=el('.workspace-pane-conversation').getBoundingClientRect(), popup=el('.turn-subagents-popover').getBoundingClientRect();
        popup.left>=pane.left && popup.right<=pane.right && popup.top>=pane.top && popup.bottom<=el('.turn-progress-control').getBoundingClientRect().top;
      }`), 'The popover fits the split as the composer grows')
    }
    await run("key('End')")
    assert.ok(await run("document.activeElement===el('.turn-subagent-row:last-child') && el('.turn-subagents-list').scrollTop>0"))
    await run("document.activeElement.click()")
    await settle()
    assert.equal(await run("document.activeElement.getAttribute('aria-label')"), 'Back to agents')
    await run("key('Escape')")
    assert.ok(await run("document.activeElement===el('.turn-subagents-trigger')"))
    console.log('Agents browser checks passed')
  } finally {
    window.destroy()
    await new Promise(resolve => server.close(resolve))
    app.quit()
  }
}
check().catch(error => { console.error(error); app.exit(1) })
