"""Check the XEP tables against the machine-readable DOAP inventory."""

from pathlib import Path
import re
import sys
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
XMPP = "{https://linkmauve.fr/ns/xmpp-doap#}"
RESOURCE = "{http://www.w3.org/1999/02/22-rdf-syntax-ns#}resource"
URL = re.compile(r"https://xmpp\.org/extensions/xep-([0-9]{4})\.html")
STATUSES = {"Implemented": "complete", "Partial": "partial", "Planned": "planned"}


def add(entries, source, number, status):
    if number in entries:
        sys.exit(f"{source}: duplicate XEP-{number}")
    if status not in STATUSES.values():
        sys.exit(f"{source}: invalid status {status!r} for XEP-{number}")
    entries[number] = status


def read_doap(path):
    entries = {}
    for item in ET.parse(path).iter(XMPP + "SupportedXep"):
        links = item.findall(XMPP + "xep")
        statuses = item.findall(XMPP + "status")
        if len(links) != 1 or len(statuses) != 1:
            sys.exit(f"{path.name}: expected one link and status per SupportedXep")
        url = links[0].get(RESOURCE, "")
        match = URL.fullmatch(url)
        if not match:
            sys.exit(f"{path.name}: invalid XEP link {url!r}")
        add(entries, path.name, match[1], (statuses[0].text or "").strip())
    return entries


def read_markdown(path):
    entries = {}
    planned = False
    for line_no, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if line.startswith("## "):
            planned = line.strip() == "## Planned XEPs"
        if not re.match(r"\s*\|\s*\[?XEP-", line):
            continue
        source = f"{path.name}:{line_no}"
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        link = re.fullmatch(r"\[XEP-([0-9]{4})\]\((.+)\)", cells[0])
        url = link and URL.fullmatch(link[2])
        if not url or url[1] != link[1]:
            sys.exit(f"{source}: invalid or mismatched XEP link {cells[0]!r}")
        if len(cells) < 3:
            sys.exit(f"{source}: incomplete XEP row")
        label = "Planned" if planned else cells[2].lstrip("✅🟡 ")
        add(entries, source, link[1], STATUSES.get(label, label))
    return entries


doap = read_doap(ROOT / "fluux-messenger.doap")
markdown = read_markdown(ROOT / "SUPPORTED_XEPS.md")
if not doap or not markdown:
    sys.exit("Expected XEP entries in both files")
errors = [
    f"XEP-{number}: fluux-messenger.doap={doap.get(number, 'missing')}, "
    f"SUPPORTED_XEPS.md={markdown.get(number, 'missing')}"
    for number in sorted(doap.keys() | markdown.keys())
    if doap.get(number) != markdown.get(number)
]
if errors:
    sys.exit("\n".join(errors))
print(f"Verified {len(doap)} matching XEP entries, including planned extensions.")
