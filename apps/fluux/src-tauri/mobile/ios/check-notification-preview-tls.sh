#!/bin/sh
set -eu

# Xcode builds the embedded notification target first. Read its processed
# product, not the template or this target's copy of the build settings.
expected=${TAURI_FLUUX_IOS_XMPP_TLS:-ring}
app_mode=${FLUUX_IOS_XMPP_TLS:?Missing app XMPP TLS mode}
if [ "$app_mode" != "$expected" ]; then
    echo "iPhone XMPP TLS mode differs between archive ($expected) and app ($app_mode)" >&2
    exit 1
fi
plist="${BUILT_PRODUCTS_DIR:?}/FluuxNotification.appex/Info.plist"
actual=$(/usr/bin/plutil -extract FluuxXmppTlsMode raw -expect string -o - "$plist")
if [ "$actual" != "$expected" ]; then
    echo "iPhone XMPP TLS mode differs between app ($expected) and notification extension ($actual)" >&2
    exit 1
fi
