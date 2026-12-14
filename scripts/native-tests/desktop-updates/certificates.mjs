import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

function openssl() {
  if (process.platform !== 'win32') return 'openssl'
  // Git's copy is present even when a Windows shell omits its Unix tools from PATH.
  const candidates = ['ProgramFiles','ProgramFiles(x86)','LOCALAPPDATA'].filter(name=>process.env[name]).map(name=>join(process.env[name],name==='LOCALAPPDATA' ? 'Programs/Git/usr/bin/openssl.exe':'Git/usr/bin/openssl.exe'))
  return candidates.find(path=>existsSync(path)) || 'openssl'
}

export async function createLocalCertificates(directory) {
  const configuration=join(directory,'openssl.cnf')
  const authority=join(directory,'authority.pem')
  const authorityKey=join(directory,'authority.key')
  const certificate=join(directory,'server.pem')
  const key=join(directory,'server.key')
  const signingRequest=join(directory,'server.csr')
  await writeFile(configuration,`[req]
distinguished_name=subject
x509_extensions=authority
prompt=no
[subject]
CN=Disposable desktop updater proof
[authority]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
[server]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:github.com,DNS:raw.githubusercontent.com,IP:127.0.0.1
`)
  const run=args=>execFileSync(openssl(),args,{stdio:'pipe'})
  run(['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',configuration,'-keyout',authorityKey,'-out',authority])
  run(['req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=Disposable desktop updater endpoint','-keyout',key,'-out',signingRequest])
  run(['x509','-req','-in',signingRequest,'-CA',authority,'-CAkey',authorityKey,'-CAcreateserial','-days','1','-extfile',configuration,'-extensions','server','-out',certificate])
  return {authority,files:{authority,certificate,key},certificate:await readFile(certificate),key:await readFile(key)}
}
