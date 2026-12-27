"""One disposable python-omemo/Oldmemo client over real STARTTLS and PEP."""
import asyncio
import ssl
import sys
import xml.etree.ElementTree as ET
from importlib.metadata import version
from pathlib import Path

from oldmemo import Oldmemo, etree
from slixmpp import ClientXMPP
from slixmpp.xmlstream.handler import Callback
from slixmpp.xmlstream.matcher import MatchXPath

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "omemo/src/interop/venv"))
from interop_common import BUNDLES, DEVICE_LISTS, InteropSessionManager, PersistentMemStorage

NS = "eu.siacs.conversations.axolotl"
PUB = "{http://jabber.org/protocol/pubsub}"
USER = "legacy@localhost"
CONTACT = "sender@localhost"


async def run():
    if version("oldmemo") != "2.1.0" or version("omemo") != "2.1.0":
        raise RuntimeError("Expected Oldmemo and python-omemo 2.1.0")
    client = ClientXMPP(USER + "/oldmemo", "pw-legacy-1")
    client.ssl_context = ssl.create_default_context(cafile=str(Path(sys.argv[1]) / "cert.pem"))
    client.enable_direct_tls = client.enable_plaintext = False
    online = asyncio.Event()
    incoming = asyncio.Queue()
    client.add_event_handler("session_start", lambda _: online.set())
    client.register_handler(Callback("legacy", MatchXPath("{jabber:client}message/{%s}encrypted" % NS), incoming.put_nowait))
    await client.connect("127.0.0.1", 45282)
    await asyncio.wait_for(online.wait(), 12)
    await client.get_roster()
    client.send_presence(ppriority=10)

    async def pep(node, element=None):
        iq = client.make_iq_get(ito=CONTACT) if element is None else client.make_iq_set()
        pub = ET.SubElement(iq.xml, PUB + "pubsub")
        if element is not None:
            publish = ET.SubElement(pub, PUB + "publish", node=NS + node)
            ET.SubElement(publish, PUB + "item", id="current").append(element)
            await iq.send()
        else:
            ET.SubElement(pub, PUB + "items", node=NS + node)
            result = await iq.send()
            return result.xml.find(".//" + PUB + "item")[0]

    storage = PersistentMemStorage()
    manager = await InteropSessionManager.create(
        backends=[Oldmemo(storage)], storage=storage, own_bare_jid=USER,
        initial_own_label=None, undecided_trust_level_name="undecided")
    own, _ = await manager.get_own_device_information()
    device = own.device_id
    await pep(f".bundles:{device}", etree.serialize_bundle(BUNDLES[NS, USER, device]))
    devices = ET.Element(f"{{{NS}}}list")
    ET.SubElement(devices, f"{{{NS}}}device", id=str(device))
    await pep(".devicelist", devices)
    DEVICE_LISTS[NS, USER] = {device: None}

    async def receive(expected):
        while True:
            stanza = await asyncio.wait_for(incoming.get(), 15)
            encrypted = stanza.xml.find(f"{{{NS}}}encrypted")
            if stanza["from"].bare != CONTACT or encrypted is None:
                continue
            if stanza["type"] == "error":
                raise RuntimeError("Oldmemo received a delivery error")
            message = await etree.parse_message(encrypted, CONTACT, USER, manager)
            content, _, _ = await manager.decrypt(message)
            if content is None:
                continue
            if content != expected.encode():
                raise RuntimeError("Oldmemo decrypted unexpected text")
            return

    while line := await asyncio.to_thread(sys.stdin.readline):
        args = line.split()
        if args != ["ready"]:
            if len(args) == 1:
                ids = {int(child.attrib["id"]): None for child in await pep(".devicelist")}
                for rid in ids:
                    bundle = await pep(f".bundles:{rid}")
                    BUNDLES[NS, CONTACT, rid] = etree.parse_bundle(bundle, CONTACT, rid)
                DEVICE_LISTS[NS, CONTACT] = ids
                await manager.update_device_list(NS, CONTACT, ids)
            else:
                await receive(args[0])
            messages, errors = await manager.encrypt(frozenset([CONTACT]), {NS: args[-1].encode()})
            if errors or len(messages) != 1:
                raise RuntimeError("Oldmemo encryption failed")
            stanza = client.make_message(mto=CONTACT, mtype="chat")
            stanza.append(etree.serialize_message(next(iter(messages))))
            stanza.send()
        print("ok")
    await client.disconnect()


if __name__ == "__main__":
    asyncio.run(run())
