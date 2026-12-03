import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {recordHeldDownload} from './native-recording.mjs'
import {rendererSourceProbe,rendererEvaluate,observeNativeUpdater} from './renderer-probe.mjs'

export function nativeJourneys(context) {
  const {runtime,services,profiles,account,labels,versions,fresh,record,movie,evidence,family,root,rendererPort}=context
  const {ui,bridge}=runtime,u=labels.update
  const [bridgeVersion,beta2,beta10,...later]=versions,final=later.at(-1)
  const accountLabel=`${account.jid.split('@')[0]}, ${labels.presence.online}`
  const versionLabel=version=>labels.about.version.replace('{{version}}',version)
  const media=name=>`${family}-${context.scenario}-${name}`
  const shot=name=>ui.screenshot(`${media(name)}.png`)
  const preference=async expected=>{
    const actual=JSON.parse(await readFile(join(profiles.config,'update-channel.json'),'utf8'))
    assert.equal(actual,expected)
    record({event:'native-channel-preference',channel:actual})
  }
  const channel=async expected=>{
    await ui.until(()=>ui.query('select',u.channel),value=>value.exists&&String(value.value).toLowerCase()===expected,'selected channel')
    await preference(expected)
  }
  const connected=async allowLogin=>{
    if(!allowLogin) {
      await ui.until(()=>ui.query('button',accountLabel),value=>value.exists&&value.enabled,'remembered connected account without re-entering credentials')
      return
    }
    const initial=await ui.until(async()=>({healthy:await ui.query('button',accountLabel),login:await ui.query('field',labels.login.jidLabel)}),value=>value.healthy.exists||value.login.exists,'account UI','account-readiness')
    if(!initial.healthy.exists) {
      await ui.fill('field',labels.login.jidLabel,account.jid)
      if(!(await ui.query('field',labels.login.serverLabel)).exists)await ui.click('button',labels.login.advancedMode)
      await ui.fill('field',labels.login.serverLabel,'wss://127.0.0.1/xmpp')
      await ui.fill('password',labels.login.passwordLabel,account.password)
      if(!(await ui.query('checkbox','remember')).checked)await ui.click('checkbox','remember')
      assert.equal((await ui.query('checkbox','remember')).checked,true,'Remember me must be checked before connecting')
      await ui.click('button',labels.login.connect)
    }
    await ui.until(()=>ui.query('button',accountLabel),value=>value.exists&&value.enabled,'remembered connected account')
  }
  const updates=async()=>{await ui.click('button',labels.sidebar.settings);await ui.click('button',labels.settings.categories.updates)}
  const history=async version=>{
    await ui.click('button',labels.sidebar.messages)
    await ui.click('text',account.seedText)
    await ui.until(()=>ui.query('text',account.seedText),value=>value.count>=2,'persisted conversation preview and open message body')
    await shot(`history-${version.replaceAll('.','-')}`)
    const state=await services.state()
    assert.equal(state.seedDeliveries,1,'The server must not redeliver history after a replacement')
    record({event:'native-history-visible',epoch:state.epoch,seedDeliveries:state.seedDeliveries})
  }
  const installed=async version=>{
    await ui.text(versionLabel(version));record({event:'native-installed-version',version})
    await ui.click('button',labels.sidebar.messages)
    await ui.click('button',accountLabel);await ui.click('menuitem',labels.menu.about)
    await ui.text(versionLabel(version));await shot(`about-${version.replaceAll('.','-')}`)
    await bridge.issue({op:'press',key:'escape'});await updates()
  }
  const boot=async()=>{if(!(await ui.state()).running)await ui.launch();else await bridge.issue({op:'activate'});await connected(true);await updates()}
  const chooseBeta=async()=>{await ui.select(u.channel,'Beta');await ui.text(u.betaWarning);await ui.click('button',u.chooseBeta);await channel('beta')}
  const offer=async version=>{
    await ui.until(async()=>({settings:await ui.query('text',version),modal:await ui.query('text',u.version.replace('{{version}}',version))}),value=>value.settings.exists||value.modal.exists,'native update offer')
    if((await ui.query('button',u.later)).exists) {
      await shot(`startup-offer-${version.replaceAll('.','-')}`)
      await ui.click('button',u.later)
    }
    await ui.text(version)
  }
  const check=async version=>{
    await ui.click('button',u.checkForUpdates)
    if(version)await offer(version)
  }
  const evaluate=expression=>rendererEvaluate({root,runtime,port:rendererPort,expression})
  const trace=()=>evaluate(`(${observeNativeUpdater.toString()})()`)
  const calls=()=>evaluate('window.__nativeProofCalls')
  const packages=async()=>(await services.events()).filter(event=>event.event==='package-request').length
  const checkError=async()=>ui.until(async()=>({generic:await ui.query('text',u.errorGeneric),network:await ui.query('text',u.errorNetwork)}),value=>value.generic.exists||value.network.exists,'visible updater failure')
  const downloadMovie=name=>recordHeldDownload({ui,services,movie},media(name))
  const upgrade=async(version,{legacy=false}={})=>{
    await services.set({stable:version,beta:version,badSignature:false,interruptDownload:false,offline:false,malformed:false,paused:[]})
    await check(version)
    const before=await ui.state()
    if(!legacy)await services.set({paused:['download']})
    await ui.click('button',u.install)
    if(!legacy) {
      await ui.until(()=>services.state(),value=>value.pending>0,'held native download')
      const selector=await ui.query('select',u.channel)
      assert.equal(selector.enabled,false,'Channel switching must be locked during installation')
      await shot(`progress-${version.replaceAll('.','-')}`)
      await downloadMovie(`progress-${version.replaceAll('.','-')}`)
    }
    if(process.platform==='darwin') {
      await ui.text(u.readyToInstall)
      if(!legacy)assert.equal((await ui.query('select',u.channel)).enabled,false,'The downloaded candidate must keep channel switching locked until relaunch')
      await shot(`ready-to-restart-${version.replaceAll('.','-')}`)
      await ui.click('button',u.restart)
    }
    await ui.restartObserved(before.pid)
    await connected(false)
    await history(version);await updates();await installed(version)
    if(!legacy)await preference('beta')
    await shot(`installed-${version.replaceAll('.','-')}`)
  }
  return {
    async channelUI() {
      await fresh(bridgeVersion)
      await boot();await installed(bridgeVersion);await channel('stable')
      const before=await packages()
      await shot('stable-default')
      await ui.select(u.channel,'Beta');await ui.text(u.betaWarning);await shot('beta-confirmation');await ui.click('button',labels.common.cancel)
      await channel('stable')
      await chooseBeta()
      await ui.quit();await ui.launch();await connected(false);await updates();await channel('beta')
      await ui.select(u.channel,'Stable');await channel('stable');await shot('returned-stable')
      assert.equal(await packages(),before,'Choosing a channel must not install a package')
      await ui.quit()
      await fresh(beta2,'beta');await boot()
      await services.set({stable:bridgeVersion,beta:null})
      await ui.select(u.channel,'Stable');await channel('stable');await ui.text(u.waitingForStable);await installed(beta2);await shot('older-stable-waiting')
      await chooseBeta();await ui.text(u.errorNoReleases);await shot('beta-empty')
      await services.set({offline:true});await check();await checkError();await shot('feed-offline')
      await services.set({offline:false,malformed:true});await check();await checkError();await shot('feed-malformed')
      await services.set({malformed:false});await ui.quit()
    },
    async authority() {
      await fresh(bridgeVersion)
      await services.set({paused:['stable']})
      await boot()
      const startup=await ui.until(()=>services.state(),value=>value.pendingRequests.some(request=>request.channel==='stable'),'held automatic startup check')
      await ui.text(u.checking)
      await trace()
      await services.set({paused:[]})
      await ui.until(async()=>({button:await ui.query('button',u.checkForUpdates),checking:await ui.query('text',u.checking)}),value=>value.button.exists&&value.button.enabled&&!value.checking.exists,'startup check completed before the manual race')
      record({event:'native-startup-check-completed',request:startup.pendingRequests.find(request=>request.channel==='stable').request})
      const manualIndex=(await calls()).length,feedBaseline=(await services.events()).length
      await services.set({stable:final,beta:beta10,paused:['stable']})
      await check()
      const held=await ui.until(()=>services.state(),value=>value.pendingRequests.filter(request=>request.channel==='stable').length===1,'held manual Stable metadata')
      const stableRequests=(await services.events()).slice(feedBaseline).filter(event=>event.event==='feed-request'&&event.channel==='stable')
      assert.equal(stableRequests.length,1)
      assert.equal(stableRequests[0].version,final)
      assert.equal(held.pendingRequests.find(request=>request.channel==='stable').request,stableRequests[0].request)
      const observedCalls=await calls(),manual=observedCalls[manualIndex]
      assert.equal(observedCalls.length,manualIndex+1,'Only the deliberate manual check may be in flight')
      assert.equal(manual.command,'desktop_update_check');assert.equal(manual.settled,false)
      record({event:'native-manual-check-held',request:stableRequests[0].request,callback:manual.callback})
      await chooseBeta();await offer(beta10)
      assert.equal((await calls())[manualIndex].settled,false,'The manual response must still be held, not timed out, before release')
      await services.set({paused:[]})
      await ui.until(()=>services.state(),value=>value.pending===0,'released stale Stable result')
      await ui.until(calls,value=>value[manualIndex]?.callback===manual.callback&&value[manualIndex].settled,'original Stable request completed in the app')
      assert.equal((await calls())[manualIndex].obsolete,true,'The original Stable request must reach native stale-result rejection')
      const delivered=(await services.events()).find(event=>event.event==='feed-response'&&event.request===stableRequests[0].request)
      assert.equal(delivered?.status,200);assert.equal(delivered.version,final)
      await channel('beta')
      await ui.text(beta10)
      await ui.click('button',labels.sidebar.updateAvailable)
      await ui.text(u.version.replace('{{version}}',beta10));await ui.text(`Disposable candidate ${beta10}`)
      assert.equal((await ui.query('text',final)).exists,false)
      await ui.click('button',u.later)
      assert.equal((await ui.query('text',final)).exists,false,'A late Stable result must not replace the Beta offer')
      await shot('late-stable-discarded')
      const feedCount=(await services.events()).filter(event=>event.event==='feed-request'&&event.channel==='beta').length
      const snapshot=await rendererSourceProbe({root,runtime,port:rendererPort})
      assert.equal(snapshot.channel,'beta');assert.equal(snapshot.version,beta10);assert.equal(snapshot.installedVersion,bridgeVersion)
      const afterProbe=(await services.events()).filter(event=>event.event==='feed-request'&&event.channel==='beta').length
      assert.equal(afterProbe,feedCount+1,'Renderer-supplied endpoints must still reach the fixed native Beta feed')
      record({event:'native-renderer-url-refused',channel:snapshot.channel,version:snapshot.version})
      await ui.click('button',labels.sidebar.messages)
      await ui.click('button',accountLabel);await ui.click('menuitem',labels.menu.about)
      await ui.text(versionLabel(bridgeVersion));await shot('about-shared-version')
      await bridge.issue({op:'press',key:'escape'})
      await ui.click('button',labels.sidebar.updateAvailable)
      await ui.text(u.newVersionAvailable)
      const before=await packages()
      await services.set({beta:null})
      await ui.click('button',u.updateNow);await checkError()
      assert.equal(await packages(),before,'A withdrawn candidate must be rejected before downloading')
      assert.equal((await ui.query('button',u.updateNow)).exists,false)
      await shot('withdrawn-offer-rejected');await ui.click('button',u.later)
      await updates()
      for(const adverse of ['badSignature','interruptDownload']) {
        await services.set({beta:beta10,[adverse]:true,paused:['download']})
        await check(beta10)
        const pid=(await ui.state()).pid
        const eventBaseline=(await services.events()).length
        const callBaseline=(await calls()).length
        await ui.click('button',labels.sidebar.updateAvailable)
        await ui.click('button',u.updateNow)
        await downloadMovie(adverse==='badSignature'?'download-before-signature-rejection':'download-before-interruption')
        await checkError()
        const transfer=await ui.until(async()=>{
          const events=(await services.events()).slice(eventBaseline)
          const request=events.find(event=>event.event==='package-request'&&event.version===beta10)
          const end=events.find(event=>event.event==='package-transfer'&&event.request===request?.request)
          return {request,end}
        },value=>!!value.request&&!!value.end,'the exact adverse package transfer completed')
        assert.equal(transfer.request.interrupted,adverse==='interruptDownload')
        assert.equal(transfer.end.outcome,adverse==='badSignature'?'complete':'interrupted')
        assert.ok(transfer.end.bytes>0)
        if(adverse==='badSignature')assert.equal(transfer.end.bytes,transfer.end.total)
        else assert.ok(transfer.end.bytes<transfer.end.total)
        const nativeCall=(await calls()).slice(callBaseline).find(call=>call.command==='desktop_update_install')
        assert.equal(nativeCall?.settled,true);assert.equal(nativeCall.ok,false)
        assert.ok(nativeCall.bytes>0,'The app must receive package bytes, not just a server request')
        if(adverse==='badSignature')assert.equal(nativeCall.bytes,transfer.end.total)
        else assert.ok(nativeCall.bytes<transfer.end.total)
        if(adverse==='badSignature')assert.equal(nativeCall.signatureRejected,true,'Full delivery must reach signature verification')
        record({event:'native-adverse-package-rejected',adverse,...transfer.end,signatureRejected:nativeCall.signatureRejected,receivedBytes:nativeCall.bytes})
        assert.equal((await ui.state()).pid,pid)
        assert.equal((await ui.query('button',u.updateNow)).exists,false)
        await shot(adverse==='badSignature'?'signature-rejected':'download-interrupted')
        await ui.click('button',u.later);await installed(bridgeVersion)
        await services.set({[adverse]:false})
      }
      if(process.platform==='win32')await context.foregroundProbe()
      await upgrade(beta2)
      const beforeStableOffer=await packages()
      await services.set({stable:final,beta:final});await check(final);await channel('beta')
      assert.equal(await packages(),beforeStableOffer,'Offering Stable while following Beta must still require installation confirmation')
      await shot('beta-offers-newer-stable');await ui.quit()
    },
    async signedJourneys() {
      await fresh(context.legacy.version)
      await boot();await history(context.legacy.version);await updates();await installed(context.legacy.version)
      await upgrade(bridgeVersion,{legacy:true})
      await channel('stable');await chooseBeta()
      for(const version of [beta2,beta10,...later.slice(0,-1)])await upgrade(version)
      const before=await packages()
      const beforeStable=await ui.state()
      await services.set({stable:bridgeVersion})
      await ui.select(u.channel,'Stable');await channel('stable');await ui.text(u.waitingForStable)
      await installed(versions.at(-2))
      assert.equal((await ui.state()).pid,beforeStable.pid,'Choosing older Stable must not replace the installed prerelease process')
      assert.equal((await ui.query('button',u.install)).exists,false)
      assert.equal(await packages(),before)
      await shot('signed-waiting-before-final')
      await services.set({stable:final,beta:final});await check(final)
      const previous=await ui.state()
      await ui.click('button',u.install)
      if(process.platform==='darwin'){await ui.text(u.readyToInstall);await ui.click('button',u.restart)}
      await ui.restartObserved(previous.pid);await connected(false);await history(final);await updates();await installed(final);await channel('stable')
      await shot('signed-final-stable');await ui.quit()
    },
    async freshBeta() {
      for(const choice of [undefined,'stable','corrupt']) {
        await fresh(beta2,choice)
        await boot()
        const expected=choice===undefined?'beta':'stable'
        await channel(expected);await installed(beta2)
        await shot(`fresh-beta-${choice||'absent'}`)
        const before=await packages()
        await ui.quit();await ui.launch();await connected(false);await updates();await channel(expected)
        assert.equal(await packages(),before,'Fresh installation and restart must not silently update')
        await shot(`fresh-beta-${choice||'absent'}-reopened`);await ui.quit()
      }
    },
  }
}
