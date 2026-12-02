import {readFileSync,appendFileSync} from 'node:fs'
import {createLocalServices} from './local-services.mjs'

if(process.env.GITHUB_ACTIONS!=='true'||process.env.RUNNER_ENVIRONMENT!=='github-hosted'||!['darwin','win32'].includes(process.platform))throw new Error('Local native services require a disposable hosted Mac or Windows runner')
const input=[]
for await(const chunk of process.stdin)input.push(chunk)
const config=JSON.parse(Buffer.concat(input).toString('utf8'))
if(config.httpsPort!==443||typeof config.events!=='string')throw new Error('Invalid fixed-feed fixture configuration')
let services,stopping=false
const stop=async()=>{
  if(stopping)return
  stopping=true
  try{await services?.close();process.exitCode=0}
  catch{process.stderr.write('Local fixture cleanup failed\n');process.exitCode=1}
}
try {
  services=await createLocalServices({...config,certificate:readFileSync(config.certificate),key:readFileSync(config.key),record:event=>appendFileSync(config.events,JSON.stringify(event)+'\n'),onShutdown:()=>{void stop()}})
  if(process.platform==='darwin') {
    const uid=Number(process.env.SUDO_UID),gid=Number(process.env.SUDO_GID)
    if(process.getuid()!==0||!Number.isSafeInteger(uid)||uid<=0||!Number.isSafeInteger(gid)||gid<0)throw new Error('Binding the fixed HTTPS port requires a disposable runner privilege handoff')
    // Only the bind needs privilege; package serving and account fixtures run as the original runner user.
    process.setgroups([gid]);process.setgid(gid);process.setuid(uid)
  }
  process.on('SIGTERM',()=>{void stop()})
  process.on('SIGINT',()=>{void stop()})
  process.stdout.write(JSON.stringify({ready:true,port:services.port,controlPort:services.controlPort})+'\n')
} catch {
  await services?.close()
  process.stderr.write('Could not start the disposable fixed-feed services\n')
  process.exitCode=1
}
