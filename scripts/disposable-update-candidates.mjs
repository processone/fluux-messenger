import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { configureDesktopRelease } from './desktop-release-identity.mjs'
import { releaseIdentity, compareVersions } from './update-channel-contract.mjs'

export function candidateSequence(versions) {
  if (!Array.isArray(versions) || versions.length < 4 || versions.length > 35) throw new Error('Expected bridge, two Betas, optional RCs and final')
  const identities=versions.map(version=>releaseIdentity(`v${version}`))
  const previews=identities.slice(1,-1)
  if (identities[0].kind !== 'stable' || identities.at(-1).kind !== 'stable' || previews[0].kind !== 'beta' || previews[1].kind !== 'beta' || previews.slice(2).some(identity=>identity.kind !== 'rc')) throw new Error('Expected bridge, two Betas, optional RCs and final')
  for (let index=1;index<identities.length;index++) if (compareVersions(identities[index].version,identities[index-1].version) <= 0) throw new Error('Candidate sequence must move forward')
  if (identities.slice(1).some(identity=>identity.base !== identities[1].base)) throw new Error('Previews and final must share the same target version')
  return identities
}

export function configureCandidateRelease(root,identity,platform) {
  const file=resolve(root,'apps/fluux/src-tauri/Cargo.toml')
  const cargo=readFileSync(file,'utf8')
  const header=/^\[package\]\s*$/m.exec(cargo)
  if (!header) throw new Error('Missing Cargo package section')
  const start=header.index+header[0].length
  const remaining=cargo.slice(start)
  const next=remaining.search(/^\[/m)
  const end=next < 0 ? cargo.length : start+next
  const section=cargo.slice(start,end)
  if ([...section.matchAll(/^version\s*=\s*"[^"]+"/gm)].length !== 1) throw new Error('Expected exactly one Cargo package version')
  configureDesktopRelease(root,`v${identity.version}`,platform)
  // Match release preparation's numeric Cargo version while desktop-release.json owns the full identity.
  writeFileSync(file,cargo.slice(0,start)+section.replace(/^version\s*=\s*"[^"]+"/m,`version = "${identity.base}"`)+cargo.slice(end))
}
