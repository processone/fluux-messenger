#!/usr/bin/env python3
"""Derive a disposable native journey launcher without editing the Fluux checkout."""
from pathlib import Path
import sys

repo, target = map(Path, sys.argv[1:])
repo, target = repo.resolve(), target.resolve()
src = repo / 'scripts/native-tests/linux-gui/run.mjs'
text = src.read_text()


def replace(before, after):
    global text
    assert text.count(before) == 1, before
    text = text.replace(before, after)


replace("from './webdriver.mjs'", f"from '{src.with_name('webdriver.mjs').as_uri()}'")
replace("const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')",
        f'const root = {str(repo)!r}')
replace("  } finally {\n    try { await client.close() } finally { await pending }",
        "  if (config.journey) await (await import(config.journey.module)).run(client, config.journey, evidence, async () => {\n"
        "      const matches = []\n"
        "      for (const pid of await groupMembers(group)) {\n"
        "        try { if (await readlink(`/proc/${pid}/exe`) === app) matches.push(pid) }\n"
        "        catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error }\n"
        "      }\n"
        "      assert.equal(matches.length, 1, 'Expected exactly one owned native Fluux process')\n"
        "      return matches[0]\n"
        "    })\n"
        "  } finally {\n    try { await client.close() } finally { await pending }")
replace("['--app', '--driver', '--evidence']", "['--app', '--driver', '--evidence', '--journey']")
replace("  const profile = await mkdtemp(join(tmpdir(), 'fluux-linux-gui-'))",
        "  const journey = JSON.parse(await readFile(options.journey, 'utf8'))\n"
        "  const profile = await mkdtemp(join(journey.scratch || tmpdir(), 'fluux-linux-gui-'))")
replace("GDK_BACKEND: 'x11' }", "GDK_BACKEND: 'x11', SSL_CERT_FILE: journey.ca }")
# Avoid sockaddr_un's path limit in the task's long scratch path. The abstract
# socket is private to the loopback-only network namespace and this session.
replace("' + profile + '</listen>", "' + `fluux-cancel-${process.pid}-${randomBytes(8).toString('hex')}` + '</listen>")
replace('unix:tmpdir=', 'unix:abstract=')
replace("fail: options['fail-after-session'] })", "fail: options['fail-after-session'], journey })")
target.write_text(text)
