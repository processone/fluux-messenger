#!/usr/bin/env bash
#
# Make the next apt try ask the runner's next Ubuntu mirror first: the mirror
# apt tries first moves to the end of the mirror list.
#
# GitHub's Ubuntu images whose apt sources name a mirror list (mirror+file:) reach
# the archive through it (Azure's mirror, then archive.ubuntu.com, then
# security.ubuntu.com); where the sources name the archive directly, the new order
# changes nothing. apt moves to the next mirror only when a file fails, and a slow
# mirror never fails a file: it keeps sending bytes, so apt's per-file timeout
# never fires. A try cut for time would otherwise ask the same slow mirror again.
#
# The list keeps the same mirrors; only their order changes. apt orders mirrors
# by their priority field, not by line, so the new order is written as explicit
# priorities. A list in any other form is left unchanged, and the next try asks
# the same mirrors.
#
# Usage: scripts/ci-apt-next-mirror.sh [mirror list]   (default /etc/apt/apt-mirrors.txt)
#
set -euo pipefail

list=${1:-/etc/apt/apt-mirrors.txt}

keep() {
    echo "::notice::Keeping the apt mirror order: $*"
    exit 0
}

[[ -f $list && ! -L $list ]] || keep "no mirror list at $list"

# One URI per line, optionally followed by priority:N. Mirrors without a
# priority come last, as apt treats them; file order breaks ties.
order=$(awk -v OFS='\t' '
    /^[[:space:]]*($|#)/ { next }
    NF > 2 || (NF == 2 && $2 !~ /^priority:[0-9]+$/) { exit 1 }
    { print (NF == 2 ? substr($2, 10) + 0 : 2147483647), NR, $1 }
' "$list" | sort -n -k1,1 -k2,2 | cut -f3) || keep "$list holds entries other than a URI and a priority"

mapfile -t mirrors <<< "$order"
[[ ${#mirrors[@]} -ge 2 && -n ${mirrors[0]} ]] || keep "fewer than two mirrors in $list"

next=("${mirrors[@]:1}" "${mirrors[0]}")
tmp=$(mktemp "$list.XXXXXX")
for i in "${!next[@]}"; do
    printf '%s\tpriority:%d\n' "${next[i]}" "$((i + 1))"
done > "$tmp"
chmod 644 "$tmp"
mv -f "$tmp" "$list"

echo "::notice::Next apt try asks ${next[0]} first; ${mirrors[0]} moves to the end"
