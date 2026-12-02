import {readFile,stat,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import {privateProcess,requireHostedDesktop} from './hosted-command.mjs'

export async function nativeRecording(root,evidence) {
  requireHostedDesktop()
  let input
  if(process.platform==='darwin') {
    const log=join(root,'recording-devices-private.log')
    const enumeration=await privateProcess('ffmpeg',['-hide_banner','-f','avfoundation','-list_devices','true','-i',''],{log})
    // Listing devices exits without an input; an advertised screen, not that exit code, establishes capability.
    try{await enumeration.exited}finally{await enumeration.close()}
    const match=/\[(\d+)\]\s+Capture screen \d+/.exec(await readFile(log,'utf8'))
    if(!match)throw new Error('No native screen recording device is available')
    input=['-f','avfoundation','-capture_cursor','0','-framerate','24','-i',`${match[1]}:none`]
  } else input=['-f','gdigrab','-framerate','24','-draw_mouse','0','-i','desktop']
  return async(name,action)=>{
    if(!/^[a-z0-9-]+$/.test(name))throw new Error('Invalid recording name')
    const file=join(evidence,`${name}.mp4`),poster=join(evidence,`${name}.png`),log=join(root,`${name}-recording-private.log`)
    const args=['-nostdin','-hide_banner','-loglevel','error','-progress','pipe:1',...input,'-t','10','-an','-vf','scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p','-c:v','libx264','-preset','veryfast','-crf','25','-maxrate','3M','-bufsize','6M','-movflags','+faststart',file]
    const child=await privateProcess('ffmpeg',args,{log})
    let exited=false
    child.exited.then(()=>{exited=true})
    const started=performance.now()
    try {
      while(!/^frame=[1-9][0-9]*$/m.test(await readFile(log,'utf8'))) {
        if(exited||performance.now()-started>20_000)throw new Error('Native recording did not produce its first frame; no motion proof is available')
        await delay(50)
      }
      const actionStarted=performance.now()
      await action()
      if(exited||performance.now()-actionStarted>8_000)throw new Error('Native action exceeded its real-time recording; do not retain incomplete proof')
      await child.wait()
      const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','format=duration:stream=codec_type,codec_name,width,height,pix_fmt','-of','json',file],{encoding:'utf8'}))
      if(Number(probe.format.duration)<9||Number(probe.format.duration)>11||probe.streams.length!==1||probe.streams[0].codec_name!=='h264'||probe.streams[0].pix_fmt!=='yuv420p'||(await stat(file)).size>16*1024*1024)throw new Error('Native recording failed its media limits')
      execFileSync('ffmpeg',['-nostdin','-v','error','-i',file,'-ss','2','-frames:v','1',poster],{stdio:'pipe'})
      return {file,poster}
    } catch(error) {
      await child.close()
      await rm(file,{force:true});await rm(poster,{force:true})
      throw error
    } finally {await child.close()}
  }
}
