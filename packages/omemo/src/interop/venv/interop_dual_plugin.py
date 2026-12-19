#!/usr/bin/env python3
"""Exchange full OMEMO wire elements with a plugin test, using both Python backends."""

import asyncio
import json
from pathlib import Path
import sys
import xml.etree.ElementTree as ET

from oldmemo import Oldmemo, etree as old_xml
from twomemo import Twomemo, etree as two_xml

from interop_common import BUNDLES, DEVICE_LISTS, InteropSessionManager, PersistentMemStorage
from interop_decrypt_plugin import parse_sce_body
from interop_encrypt_to_plugin import sce_envelope

TWO = 'urn:xmpp:omemo:2'
OLD = 'eu.siacs.conversations.axolotl'
ALICE = 'alice@localhost'
BOB = 'bob@localhost'
WIRE = {TWO: two_xml, OLD: old_xml}


def xml_string(element, namespace):
    ET.register_namespace('', namespace)
    return ET.tostring(element, encoding='unicode')


async def reference(storage, legacy_only):
    backends = [Oldmemo(storage)] if legacy_only else [Twomemo(storage), Oldmemo(storage)]
    return await InteropSessionManager.create(
        backends=backends, storage=storage, own_bare_jid=BOB, initial_own_label=None,
        undecided_trust_level_name='undecided',
    )


async def main():
    command, folder = sys.argv[1:3]
    folder = Path(folder)
    if command == 'generate':
        for profile in ('dual', 'legacy'):
            storage = PersistentMemStorage()
            peer = await reference(storage, profile == 'legacy')
            info, _ = await peer.get_own_device_information()
            bundles = {ns: xml_string(codec.serialize_bundle(BUNDLES[(ns, BOB, info.device_id)]), ns)
                       for ns, codec in WIRE.items() if (ns, BOB, info.device_id) in BUNDLES}
            (folder / f'{profile}.json').write_text(json.dumps({'id': info.device_id, 'bundles': bundles}))
            storage.save_to(folder / f'{profile}.storage.json')
            BUNDLES.clear()
            DEVICE_LISTS.clear()
        return

    inputs = json.load(sys.stdin)
    profile = inputs['profile']
    storage = PersistentMemStorage.from_file(folder / f'{profile}.storage.json')
    peer = await reference(storage, profile == 'legacy')
    info, _ = await peer.get_own_device_information()
    for ns in WIRE:
        if (ns, BOB, info.device_id) in BUNDLES:
            DEVICE_LISTS[(ns, BOB)] = {info.device_id: None}
    for ns, wire in inputs['alice']['bundles'].items():
        sid = inputs['alice']['id']
        BUNDLES[(ns, ALICE, sid)] = WIRE[ns].parse_bundle(ET.fromstring(wire), ALICE, sid)
        await peer.update_device_list(ns, ALICE, {sid: None})

    incoming = ET.fromstring(inputs['received'])
    ns = incoming.tag.split('}', 1)[0][1:]
    message = await old_xml.parse_message(incoming, ALICE, BOB, peer) if ns == OLD else two_xml.parse_message(incoming, ALICE)
    plaintext, _, _ = await peer.decrypt(message)
    received = plaintext.decode('utf-8') if ns == OLD else parse_sce_body(plaintext)

    reply = inputs['reply']
    bodies = {OLD: reply.encode('utf-8')}
    if profile == 'dual':
        bodies[TWO] = sce_envelope(reply, ALICE, BOB)
    messages, errors = await peer.encrypt(frozenset([ALICE]), bodies)
    if errors or len(messages) != 1:
        raise RuntimeError(f'expected one routed reply, got {len(messages)} messages, {errors}')
    outgoing = next(iter(messages))
    answer = xml_string(WIRE[outgoing.namespace].serialize_message(outgoing), outgoing.namespace)
    print(json.dumps({'received': received, 'reply': answer, 'namespace': outgoing.namespace}))


if __name__ == '__main__':
    asyncio.run(main())
