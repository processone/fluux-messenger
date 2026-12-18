#!/usr/bin/env python3
"""Exercise the packaged library and oldmemo through their public interfaces."""

import asyncio
import base64
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import xml.etree.ElementTree as ET

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from oldmemo import Oldmemo, etree
from oldmemo.oldmemo import ContentImpl, PlainKeyMaterialImpl

from interop_common import BUNDLES, DEVICE_LISTS, InteropSessionManager, PersistentMemStorage

NS = 'eu.siacs.conversations.axolotl'
BOB = 'bob@localhost'
ALICE = 'alice@localhost'


def name(local):
    return f'{{{NS}}}{local}'


def bundle_json(element, device_id):
    spk = element.find(name('signedPreKeyPublic'))
    return {
        'deviceId': device_id,
        'ik': element.findtext(name('identityKey')),
        'spkId': int(spk.attrib['signedPreKeyId']),
        'spk': spk.text,
        'spkSig': element.findtext(name('signedPreKeySignature')),
        'preKeys': [
            {'id': int(pk.attrib['preKeyId']), 'key': pk.text}
            for pk in element.find(name('prekeys'))
        ],
    }


def bundle_xml(bundle):
    el = ET.Element(name('bundle'))
    ET.SubElement(el, name('signedPreKeyPublic'), signedPreKeyId=str(bundle['spkId'])).text = bundle['spk']
    ET.SubElement(el, name('signedPreKeySignature')).text = bundle['spkSig']
    ET.SubElement(el, name('identityKey')).text = bundle['ik']
    prekeys = ET.SubElement(el, name('prekeys'))
    for key in bundle['preKeys']:
        ET.SubElement(prekeys, name('preKeyPublic'), preKeyId=str(key['id'])).text = key['key']
    return el


def message_xml(message):
    el = ET.Element(name('encrypted'))
    header = ET.SubElement(el, name('header'), sid=str(message['sid']))
    for key in message['keys']:
        attrs = {'rid': str(key['rid'])}
        if key['kex']:
            attrs['prekey'] = 'true'
        ET.SubElement(header, name('key'), attrs).text = key['data']
    ET.SubElement(header, name('iv')).text = message['iv']
    if 'payload' in message:
        ET.SubElement(el, name('payload')).text = message['payload']
    return el


def message_json(element):
    header = element.find(name('header'))
    return {
        'sid': int(header.attrib['sid']),
        'iv': header.findtext(name('iv')),
        'payload': element.findtext(name('payload')),
        'keys': [
            {'rid': int(key.attrib['rid']), 'kex': key.get('prekey') in ('true', '1'), 'data': key.text}
            for key in header.findall(name('key'))
        ],
    }


@asynccontextmanager
async def library(identity=None):
    command = [os.environ.get('NODE', 'node'), str(Path(__file__).with_name('legacy_peer.mjs'))]
    if identity is not None:
        command.append(json.dumps(identity))
    peer = await asyncio.create_subprocess_exec(
        *command, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
    )

    async def call(action, **fields):
        peer.stdin.write(json.dumps({'action': action, **fields}).encode() + b'\n')
        await peer.stdin.drain()
        line = await peer.stdout.readline()
        if not line:
            raise RuntimeError(f'Legacy library process exited during {action}')
        return json.loads(line)

    try:
        yield call
    finally:
        peer.stdin.close()
        if await peer.wait() != 0:
            raise RuntimeError('Legacy library process failed')


class HistoricalIvPeer(Oldmemo):
    """Use the reference wire and ratchet with the AES-GCM nonce length older clients sent."""

    historical_iv = False

    async def encrypt_plaintext(self, plaintext):
        if not self.historical_iv:
            return await super().encrypt_plaintext(plaintext)
        key = AESGCM.generate_key(bit_length=128)
        iv = os.urandom(16)
        sealed = AESGCM(key).encrypt(iv, plaintext, None)
        return ContentImpl(sealed[:-16], iv), PlainKeyMaterialImpl(key, sealed[-16:])


async def exchange(*, library_starts):
    BUNDLES.clear()
    DEVICE_LISTS.clear()
    storage = PersistentMemStorage()
    backend = HistoricalIvPeer(storage)
    bob = await InteropSessionManager.create(
        backends=[backend], storage=storage, own_bare_jid=BOB, initial_own_label=None,
        undecided_trust_level_name='undecided',
    )
    bob_info, _ = await bob.get_own_device_information()
    bob_id = bob_info.device_id
    async with library() as call:
        alice_bundle = await call('bundle')
        alice_id = alice_bundle['deviceId']
        BUNDLES[(NS, ALICE, alice_id)] = etree.parse_bundle(bundle_xml(alice_bundle), ALICE, alice_id)
        DEVICE_LISTS[(NS, ALICE)] = {alice_id: None}
        await bob.update_device_list(NS, ALICE, {alice_id: None})

        async def send_from_library(text, *, kex):
            message = await call('encrypt', deviceId=bob_id, text=text)
            assert [key['kex'] for key in message['keys']] == [kex]
            assert len(base64.b64decode(message['iv'])) == 12
            plaintext, _, _ = await bob.decrypt(await etree.parse_message(message_xml(message), ALICE, BOB, bob))
            assert plaintext == text.encode()
            print(f'library → oldmemo | {"key exchange" if kex else "ratchet"} | 12-byte IV | {text}')

        async def send_from_reference(text, *, kex):
            messages, errors = await bob.encrypt(frozenset([ALICE]), {NS: text.encode()})
            assert not errors, errors
            assert len(messages) == 1
            message = message_json(etree.serialize_message(next(iter(messages))))
            assert [key['kex'] for key in message['keys'] if key['rid'] == alice_id] == [kex]
            iv_length = len(base64.b64decode(message['iv']))
            assert iv_length == (16 if backend.historical_iv else 12)
            if kex:
                corrupt = bytearray(base64.b64decode(message['payload']))
                corrupt[0] ^= 1
                tampered = {**message, 'payload': base64.b64encode(corrupt).decode()}
                assert await call('decrypt', message=tampered) == {'error': 'malformed'}
                assert await call('decrypt', message={**message, 'payload': None}) == {'error': 'malformed'}
                print('oldmemo → library | rejected changed and stripped ciphertext before accepting the original key exchange')
            result = await call('decrypt', message=message)
            assert result == {'text': text}, result
            print(f'oldmemo → library | {"key exchange" if kex else "ratchet"} | {iv_length}-byte IV | {text}')

        if library_starts:
            bundle = await backend.get_bundle(BOB, bob_id)
            assert await call('connect', bundle=bundle_json(etree.serialize_bundle(bundle), bob_id))
            await send_from_library('I left the tickets at reception.', kex=True)
            await send_from_reference('Thanks, I picked them up.', kex=False)
            await send_from_library('See you outside the station.', kex=False)
        else:
            await send_from_reference('The train is on platform four.', kex=True)
            await send_from_library('I am on my way.', kex=False)
            backend.historical_iv = True
            await send_from_reference('I saved you a seat.', kex=False)


# RFC 8032 §7.1 identities sort high then low after the Montgomery conversion.
IDENTITIES = (
    {'seed': '9d61b19deffd5a60ba844af492ec2cc4' '4449c5697b326919703bac031cae7f60',
     'pub': 'd75a980182b10ab7d54bfed3c964073a' '0ee172f3daa62325af021a68f707511a'},
    {'seed': '4ccd089b28ff96da9db6c346ec114e0f' '5b8a319f35aba624da8cf6ed4fb8a6fb',
     'pub': '3d4017c3e843895a92b70aa74d1b7ebc' '9c982ccf2ec4968cc0cd55f12af4660c'},
)


async def mixed_crossing(*, library_higher):
    BUNDLES.clear()
    DEVICE_LISTS.clear()
    alice_fixture, bob_fixture = IDENTITIES if library_higher else IDENTITIES[::-1]
    storage = PersistentMemStorage()
    # Seed the pinned MIT manager's disposable identity store so neither key order is probabilistic.
    await storage.store('/ikp/is_seed', True)
    await storage.store_bytes('/ikp/key', bytes.fromhex(bob_fixture['seed']))
    backend = Oldmemo(storage)
    bob = await InteropSessionManager.create(
        backends=[backend], storage=storage, own_bare_jid=BOB, initial_own_label=None,
        undecided_trust_level_name='undecided',
    )
    bob_info, _ = await bob.get_own_device_information()
    bob_id = bob_info.device_id
    bob_bundle = bundle_json(etree.serialize_bundle(await backend.get_bundle(BOB, bob_id)), bob_id)
    async with library(alice_fixture) as call:
        alice_bundle = await call('bundle')
        alice_id = alice_bundle['deviceId']
        assert (base64.b64decode(alice_bundle['ik']) > base64.b64decode(bob_bundle['ik'])) == library_higher
        BUNDLES[(NS, ALICE, alice_id)] = etree.parse_bundle(bundle_xml(alice_bundle), ALICE, alice_id)
        DEVICE_LISTS[(NS, ALICE)] = {alice_id: None}
        await bob.update_device_list(NS, ALICE, {alice_id: None})
        assert await call('connect', bundle=bob_bundle)

        async def reference_encrypt(text, *, kex):
            messages, errors = await bob.encrypt(frozenset([ALICE]), {NS: text.encode()})
            assert not errors, errors
            assert len(messages) == 1
            message = message_json(etree.serialize_message(next(iter(messages))))
            assert [key['kex'] for key in message['keys'] if key['rid'] == alice_id] == [kex]
            return message

        async def reference_decrypt(message, expected):
            decoded = await etree.parse_message(message_xml(message), ALICE, BOB, bob)
            plaintext, _, _ = await bob.decrypt(decoded)
            assert plaintext == expected.encode()

        first_library = await call('encrypt', deviceId=bob_id, text='I picked up the tickets.')
        first_reference = await reference_encrypt('I am by the station.', kex=True)
        queued_early = await reference_encrypt('I am near the doors.', kex=True)
        queued_late = await reference_encrypt('I am under the station sign.', kex=True)
        assert first_library['keys'][0]['kex']
        await reference_decrypt(first_library, 'I picked up the tickets.')
        assert await call('decrypt', message=first_reference) == {'text': 'I am by the station.'}
        print(f'Mixed crossing | library key sorts {"higher" if library_higher else "lower"} | both starts decrypt')

        assert await call('decrypt', message=queued_early) == {'text': 'I am near the doors.'}
        print('Mixed crossing | the queued start decrypts before the first reply without selecting a ratchet')

        # No reference acknowledgement has reached the library before it sends its first reply.
        first_reply = await call('encrypt', deviceId=bob_id, text='I am walking over.')
        await reference_decrypt(first_reply, 'I am walking over.')
        print('Mixed crossing | the reference decrypts the library’s first reply without prior acknowledgement')
        reply = await reference_encrypt('I will wait outside.', kex=False)
        corrupt = bytearray(base64.b64decode(reply['payload']))
        corrupt[0] ^= 1
        assert await call('decrypt', message={**reply, 'payload': base64.b64encode(corrupt).decode()}) == {'error': 'malformed'}
        assert await call('decrypt', message=reply) == {'text': 'I will wait outside.'}
        assert await call('decrypt', message=queued_late) == {'text': 'I am under the station sign.'}
        print('Mixed crossing | another queued start decrypts after the peer’s reply')
        confirmed = await call('encrypt', deviceId=bob_id, text='See you at the entrance.')
        assert not confirmed['keys'][0]['kex']
        await reference_decrypt(confirmed, 'See you at the entrance.')
        follow_up = await reference_encrypt('I am at the entrance.', kex=False)
        assert not follow_up['keys'][0]['kex']
        assert await call('decrypt', message=follow_up) == {'text': 'I am at the entrance.'}
        print('Mixed crossing | changed reply rejected; ordinary follow-up decrypts both ways')


async def main():
    await exchange(library_starts=True)
    await exchange(library_starts=False)
    await mixed_crossing(library_higher=False)
    await mixed_crossing(library_higher=True)


if __name__ == '__main__':
    asyncio.run(main())
