import {readFile,stat,rm,mkdir,writeFile,rename} from 'node:fs/promises'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import {requireHostedDesktop} from './hosted-command.mjs'

export async function nativeRecording(root,evidence,runtime,record) {
  requireHostedDesktop()
  return async(name,action,verify,observe)=>{
    if(!/^[a-z0-9-]+$/.test(name))throw new Error('Invalid recording name')
    const stage=join(root,`${name}-movie-private`)
    await mkdir(stage)
    const file=join(stage,'movie.mp4'),poster=join(stage,'poster.png')
    const frames=[]
    let dimensions,nextFrame=0
    const capture=async()=>{
      const filename=`${name}-frame-${nextFrame++}.png`
      await runtime.bridge.issue({op:'capture',filename})
      const path=join(runtime.captures,filename),png=await readFile(path)
      if(png.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw new Error('Owned window capture is not a PNG')
      const size=[png.readUInt32BE(16),png.readUInt32BE(20)]
      if(size.some(value=>value<100||value>4096)||dimensions&&size.some((value,index)=>value!==dimensions[index]))throw new Error('Owned window dimensions changed during recording')
      dimensions=size
      return path
    }
    try {
      const captured=await captureDownloadFrames(capture,action,{verify,observe})
      frames.push(...captured.frames)
      const {duration}=captured
      // Preserve capture timestamps; native capture latency must not speed up or slow down the action.
      const quote=path=>`'${path.replaceAll("'","'\\''")}'`
      const timeline=join(stage,'frames.txt')
      await writeFile(timeline,frames.map((frame,index)=>`file ${quote(frame.path)}\nduration ${(frames[index+1]?.at??duration)-frame.at}\n`).join('')+`file ${quote(frames.at(-1).path)}\n`,{flag:'wx',mode:0o600})
      execFileSync('ffmpeg',['-nostdin','-v','error','-f','concat','-safe','0','-i',timeline,'-t',String(duration),'-an','-vf','fps=24,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p','-c:v','libx264','-preset','veryfast','-crf','25','-maxrate','3M','-bufsize','6M','-movflags','+faststart',file],{stdio:'pipe'})
      const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','format=duration:stream=codec_type,codec_name,width,height,pix_fmt','-of','json',file],{encoding:'utf8'}))
      const stream=probe.streams[0]
      if(Number(probe.format.duration)<9||Number(probe.format.duration)>11||probe.streams.length!==1||stream.codec_name!=='h264'||stream.pix_fmt!=='yuv420p'||stream.width!==1280||stream.height!==720||(await stat(file)).size>16*1024*1024)throw new Error('Native recording failed its media limits')
      execFileSync('ffmpeg',['-nostdin','-v','error','-i',file,'-ss','2','-frames:v','1',poster],{stdio:'pipe'})
      record({event:'native-window-recording',name,frames:frames.length,duration,maxFrameGap:Math.max(...frames.slice(1).map((frame,index)=>frame.at-frames[index].at)),source:'owned-window-only',scope:'held download progress before replacement',download:captured.verification,timing:'native capture timestamps'})
      await rename(file,join(evidence,`${name}.mp4`))
      await rename(poster,join(evidence,`${name}.png`))
      return {file:join(evidence,`${name}.mp4`),poster:join(evidence,`${name}.png`)}
    } catch {
      throw new Error('Owned-window recording did not complete; private captures were not published')
    } finally {
      for(const frame of frames)await rm(frame.path,{force:true})
      await rm(stage,{recursive:true,force:true})
    }
  }
}

export async function recordHeldDownload({ui,services,movie},name) {
  const starting=await ui.until(()=>services.state(),value=>value.pendingRequests.some(request=>request.channel==='download'),'held download before scoped capture')
  const requests=starting.pendingRequests.filter(request=>request.channel==='download')
  if(requests.length!==1)throw new Error('Recording requires one live download')
  const request=requests[0].request
  const before=(await services.events()).find(event=>event.event==='package-held'&&event.phase==='download'&&event.request===request)
  if(!before||before.bytes<=0||before.bytes>=before.total)throw new Error('Missing initial download byte boundary')
  const progress=async()=>{
    const value=await ui.query('progress','')
    if(!value.exists||!/^([0-9]{1,2}|100)%$/.test(value.label))return undefined
    return Number(value.label.slice(0,-1))
  }
  const initialPercent=await ui.until(progress,value=>Number.isInteger(value)&&value>=0&&value<100,'rendered initial download progress')
  let after,advancedPercent
  const sameHold=async()=>{
    const held=(await services.state()).pendingRequests.filter(value=>value.channel==='download-finish')
    if(held.length!==1||held[0].request!==request)throw new Error('Recording lost its live download request')
  }
  await movie(name,async()=>{
    await services.set({paused:['download-finish']})
    await ui.until(()=>services.state(),value=>value.pendingRequests.some(value=>value.channel==='download-finish'),'download held after advancement')
    await sameHold()
    after=(await services.events()).find(event=>event.event==='package-held'&&event.phase==='download-finish'&&event.request===request)
    if(!after||after.total!==before.total||after.bytes<=before.bytes||after.bytes>=after.total)throw new Error('Recorded download did not advance')
  },async()=>{
    const finalPercent=await progress()
    if(!Number.isInteger(advancedPercent)||!Number.isInteger(finalPercent)||finalPercent<advancedPercent||finalPercent>=100)throw new Error('Rendered download progress was not preserved')
    await sameHold()
    return {request,initialBytes:before.bytes,advancedBytes:after.bytes,total:after.total,initialPercent,advancedPercent,finalPercent}
  },async()=>{
    const value=await progress()
    if(!Number.isInteger(value)||value<=initialPercent||value>=100)return false
    advancedPercent=value
    return true
  })
  await services.set({paused:[]})
}

export async function captureDownloadFrames(capture,advance,{milliseconds=10_000,verify,observe}={}) {
  if(typeof verify!=='function'||typeof observe!=='function')throw new Error('Recording requires validation before encoding')
  const first=await capture(),started=performance.now(),frames=[{path:first,at:0}]
  let actionError,settled=false,advancedFrame=false
  const advancing=Promise.resolve().then(advance).then(()=>{settled=true},error=>{actionError=error;settled=true})
  try {
    do {
      const advanced=settled&&!actionError&&(advancedFrame||await observe())
      const path=await capture()
      if(advanced)advancedFrame=true
      frames.push({path,at:(performance.now()-started)/1000})
      if(actionError)throw actionError
      if(performance.now()-started>8_000&&!settled)throw new Error('The transfer control exceeded its recording deadline')
      if(performance.now()-started<milliseconds)await delay(1000/24)
    } while(performance.now()-started<milliseconds)
    await advancing
    if(actionError)throw actionError
    if(!advancedFrame)throw new Error('No later frame captured the verified download advancement')
    const verification=await verify()
    const duration=Math.max(milliseconds/1000,frames.at(-1).at+0.05)
    if(duration>(milliseconds/1000)+1||frames.length<3)throw new Error('Native window capture did not complete in real time')
    return {frames,duration,verification}
  } finally {await advancing}
}
