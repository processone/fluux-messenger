#!/bin/sh
set -eu

# Xcode builds the embedded notification target first. Read its processed
# product, not the template or this target's copy of the build settings.
expected=${FLUUX_IOS_XMPP_TLS:?Missing archive-wide XMPP TLS mode}
plist="${BUILT_PRODUCTS_DIR:?}/FluuxNotification.appex/Info.plist"
actual=$(/usr/bin/plutil -extract FluuxXmppTlsMode raw -expect string -o - "$plist")
if [ "$actual" != "$expected" ]; then
    echo "iPhone XMPP TLS mode differs between app ($expected) and notification extension ($actual)" >&2
    exit 1
fi
