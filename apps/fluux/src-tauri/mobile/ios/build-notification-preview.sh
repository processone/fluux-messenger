#!/bin/sh
set -eu
NSE_SOURCE="${SRCROOT}/../../nse-openpgp"
NSE_OUTPUT="${DERIVED_FILE_DIR}/NotificationPreview"
export PATH="${HOME}/.cargo/bin:${PATH}"
# Only the simulator CI job creates this directory after generating the project.
# Keep the linked library in DerivedData and always run Cargo, even on a hit.
export CARGO_TARGET_DIR="${NSE_OUTPUT}/target"
# Xcode may request multiple slices. Cargo separates them by target triple.
if [ "${PLATFORM_NAME}:${FLUUX_IOS_XMPP_TLS:-}" = iphonesimulator:ring ] &&
   [ -d "${SRCROOT}/.ci-nse-target" ]; then
    export CARGO_TARGET_DIR="${SRCROOT}/.ci-nse-target/cargo"
fi
export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-15.0}"
mkdir -p "${NSE_OUTPUT}/lib"
case "${FLUUX_IOS_XMPP_TLS:?Missing archive-wide XMPP TLS mode}" in
  ring) NSE_FEATURES= ;;
  hybrid-provider) NSE_FEATURES=mobile-hybrid ;;
  level3) NSE_FEATURES=level3-qualified ;;
  *) echo 'Invalid FLUUX_IOS_XMPP_TLS for notification preview' >&2; exit 1 ;;
esac
build_preview() {
    if [ -n "$NSE_FEATURES" ]; then
        set -- "$@" --features "$NSE_FEATURES"
    fi
    cargo build --locked --release --lib "$@"
}
set --
for NSE_ARCH in ${ARCHS}; do
    case "${PLATFORM_NAME}:${NSE_ARCH}" in
      iphoneos:arm64) NSE_TARGET=aarch64-apple-ios ;;
      iphonesimulator:arm64) NSE_TARGET=aarch64-apple-ios-sim ;;
      iphonesimulator:x86_64) NSE_TARGET=x86_64-apple-ios ;;
      *) echo 'Unsupported notification-preview architecture' >&2; exit 1 ;;
    esac
    build_preview --target "${NSE_TARGET}" --manifest-path "${NSE_SOURCE}/Cargo.toml"
    set -- "$@" "${CARGO_TARGET_DIR}/${NSE_TARGET}/release/libfluux_nse_openpgp.a"
done
xcrun lipo -create "$@" -output "${NSE_OUTPUT}/lib/libfluux_nse_openpgp.a"
