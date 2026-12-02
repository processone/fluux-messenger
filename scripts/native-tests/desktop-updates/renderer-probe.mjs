import {readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import WebSocket from 'ws'
import {hostedCommand,requireHostedDesktop} from './hosted-command.mjs'

export async function rendererSourceProbe(options) {
  return rendererEvaluate({...options,expression:"window.__TAURI_INTERNALS__.invoke('desktop_update_check',{url:'https://renderer-source-probe.invalid/latest.json',endpoints:['https://renderer-source-probe.invalid/latest.json']})"})
}

export async function rendererEvaluate({root,runtime,port,expression}) {
  requireHostedDesktop()
  const before=await runtime.ui.state()
  if(!before.running)throw new Error('The exact fixture must be running before its renderer probe')
  if(process.platform==='win32') {
    await runtime.bridge.issue({op:'renderer-owner',port})
    const response=await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(10_000)})
    if(!response.ok)throw new Error('The fixture renderer debugging endpoint is unavailable')
    const pages=(await response.json()).filter(page=>page.type==='page'&&new URL(page.url).hostname==='tauri.localhost')
    if(pages.length!==1)throw new Error('The exact fixture renderer was not identified')
    const endpoint=new URL(pages[0].webSocketDebuggerUrl)
    if(endpoint.protocol!=='ws:'||!['127.0.0.1','localhost'].includes(endpoint.hostname)||endpoint.port!==String(port))throw new Error('The renderer debugger is not the owned loopback endpoint')
    const socket=new WebSocket(endpoint)
    let timer
    try {
      const snapshot=await new Promise((resolve,reject)=>{
        timer=setTimeout(()=>reject(new Error('Fixture renderer invocation expired')),30_000)
        socket.addEventListener('error',()=>reject(new Error('Fixture renderer debugging failed')))
        socket.addEventListener('open',()=>socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}})))
        socket.addEventListener('message',event=>{
          try {
            const result=JSON.parse(event.data)
            if(result.id!==1)return
            if(result.error||result.result?.exceptionDetails)reject(new Error('The native renderer invocation failed'))
            else resolve(result.result?.result?.value)
          } catch {reject(new Error('The native renderer debugger returned an invalid response'))}
        })
      })
      const after=await runtime.ui.state()
      if(!after.running||after.pid!==before.pid)throw new Error('The renderer probe lost its exact fixture process')
      return snapshot
    } finally {clearTimeout(timer);socket.close()}
  }
  const id=randomUUID()
  const result=join(root,`renderer-${id}-result-private.json`),commands=join(root,`renderer-${id}-commands-private.txt`)
  const js=`return JSON.stringify(await (${expression}));`
  const output=`void (^save)(NSDictionary *)=^(NSDictionary *value){NSData *data=[NSJSONSerialization dataWithJSONObject:value options:0 error:nil];[data writeToFile:@${JSON.stringify(result)} atomically:YES];}; NSMutableArray *queue=[NSMutableArray array];for(NSWindow *window in [NSApp windows]){if(window.contentView)[queue addObject:window.contentView];} WKWebView *web=nil;while(queue.count){NSView *view=queue.lastObject;[queue removeLastObject];if([view isKindOfClass:[WKWebView class]]){web=(WKWebView *)view;break;}[queue addObjectsFromArray:view.subviews];}if(!web){save(@{ @"ok":@NO });return;}[web callAsyncJavaScript:@${JSON.stringify(js)} arguments:@{} inFrame:nil inContentWorld:[WKContentWorld pageWorld] completionHandler:^(id value,NSError *error){if(error||![value isKindOfClass:[NSString class]])save(@{ @"ok":@NO });else save(@{ @"ok":@YES,@"snapshot":value });}];`
  await writeFile(commands,`expression -l objective-c++ -- @import AppKit; @import WebKit;\nexpression -l objective-c++ -- (void)dispatch_async(dispatch_get_main_queue(), ^{${output}})\nprocess detach\nquit\n`,{flag:'wx',mode:0o600})
  await hostedCommand('sudo',['-n','xcrun','lldb','-b','-p',String(before.pid),'-s',commands],{log:join(root,`renderer-${id}-debugger-private.log`)})
  const deadline=performance.now()+20_000
  for(;;) {
    try {
      const value=JSON.parse(await readFile(result,'utf8'))
      if(value.ok!==true)throw new Error('Native WebKit renderer invocation was rejected')
      const after=await runtime.ui.state()
      if(!after.running||after.pid!==before.pid)throw new Error('The renderer probe lost its exact fixture process')
      return JSON.parse(value.snapshot)
    } catch(error) {
      if(error.code!=='ENOENT')throw error
      if(performance.now()>=deadline)throw new Error('Native WebKit renderer result is unavailable; no URL-authority proof was produced')
      await delay(100)
    }
  }
}

export function observeNativeUpdater() {
  if(window.__nativeProofCalls)throw new Error('Already observing updater commands')
  const calls=window.__nativeProofCalls=[]
  const transport=window.fetch.bind(window)
  const callbacks=window.__TAURI_INTERNALS__.callbacks
  // Tauri makes invoke/IPC immutable; observe its callback map without replacing the native command path.
  window.fetch=(url,options)=>{
    const endpoint=new URL(typeof url==='string'?url:url.url??String(url),window.location.href),command=decodeURIComponent(endpoint.pathname.slice(1))
    const native=endpoint.protocol==='ipc:'&&endpoint.hostname==='localhost'||endpoint.hostname==='ipc.localhost'
    if(native&&['desktop_update_check','desktop_update_install'].includes(command)){
      const call={command,settled:false,bytes:0};calls.push(call)
      for(const [header,ok] of [['Tauri-Callback',true],['Tauri-Error',false]]){
        const id=Number(options.headers.get(header)),handle=callbacks.get(id)
        if(typeof handle!=='function')throw new Error('Missing native command callback')
        if(ok)call.callback=id
        callbacks.set(id,value=>{
          call.settled=true;call.ok=ok
          if(!ok){call.signatureRejected=/signature/i.test(String(value));call.obsolete=String(value)==='Obsolete update check'}
          return handle(value)
        })
      }
      if(command==='desktop_update_install'){
        const channel=JSON.parse(options.body).onEvent
        if(typeof channel!=='string'||!/^__CHANNEL__:[0-9]+$/.test(channel))throw new Error('Missing native progress channel')
        const id=Number(channel.slice('__CHANNEL__:'.length)),handle=callbacks.get(id)
        if(typeof handle!=='function')throw new Error('Missing native progress callback')
        callbacks.set(id,value=>{
          if(value.message?.event==='Progress')call.bytes+=value.message.data.chunkLength
          return handle(value)
        })
      }
    }
    return transport(url,options)
  }
  return calls
}
