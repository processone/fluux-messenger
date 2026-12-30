#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export LC_ALL=C

fail() { echo "::error::Browser APT preflight: $*" >&2; exit 1; }

[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]] ||
    fail 'requires a GitHub-hosted runner'
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 26.04 && $VERSION_CODENAME == resolute ]] ||
    fail 'requires Ubuntu 26.04 (resolute)'
arch=$(dpkg --print-architecture)
source_file=/etc/apt/sources.list.d/ubuntu.sources
mirror_file=/etc/apt/apt-mirrors.txt
keyring=/usr/share/keyrings/ubuntu-archive-keyring.gpg
case "$arch" in
    amd64) archive=https://archive.ubuntu.com/ubuntu; security=https://security.ubuntu.com/ubuntu ;;
    arm64) archive=https://ports.ubuntu.com/ubuntu-ports; security=$archive ;;
    *) fail 'unsupported Ubuntu package architecture' ;;
esac

image=${ImageVersion:-unknown}
[[ $image =~ ^[a-zA-Z0-9._-]+$ ]] || image=unknown
if [[ -L $source_file || ( -e $source_file && ! -f $source_file ) ]]; then
    fail 'the default Ubuntu source is not a regular file'
elif [[ ! -e $source_file ]]; then
    state=missing
elif [[ ! -s $source_file ]]; then
    state=empty
else
    state=nonempty
fi
printf 'Browser APT preflight: Ubuntu 26.04, architecture=%s, image=%s, default source=%s\n' \
    "$arch" "$image" "$state"

# APT can acquire an optimized variant instead of a separate base-architecture index.
# Limit the accepted targets to the native architecture and its dpkg-defined variants.
native_target_arches=" $arch "
variant_table=/usr/share/dpkg/varianttable
if [[ -r $variant_table ]]; then
    native_target_arches+=$(awk -v base="$arch" '$1 ~ /^[a-z0-9]+$/ && $2 == base { printf "%s ", $1 }' "$variant_table")
fi

native_package_target() {
    [[ -n $1 && $native_target_arches == *" $1 "* ]]
}

expected_pocket() {
    case "$1" in
        resolute|resolute-updates|resolute-security|resolute-backports) return 0 ;;
        *) return 1 ;;
    esac
}

ubuntu_repository() {
    local uri=${1%/}
    [[ $uri == "mirror+file:$mirror_file" ||
       $uri =~ ^https?://(([a-z0-9.-]+\.)?archive|security|old-releases)\.ubuntu\.com/ubuntu$ ||
       $uri =~ ^https?://ports\.ubuntu\.com/ubuntu-ports$ ]]
}

[[ -s $keyring ]] || fail 'the installed Ubuntu archive keyring is missing or empty'
scripts/ci-apt-prepare.sh

# Suite names alone are not Ubuntu identities: third-party feeds also publish "resolute".
# --no-release-info exposes enabled targets even before any package lists exist.
configured=$(apt-get --no-release-info indextargets \
    --format '$(CREATED_BY)|$(ARCHITECTURE)|$(RELEASE)|$(REPO_URI)' 2>/dev/null) ||
    fail 'could not read effective APT targets; leaving Ubuntu sources unchanged'
has_ubuntu=false
has_other_resolute=false
while IFS='|' read -r type target_arch pocket uri; do
    [[ $type == Packages ]] || continue
    if ubuntu_repository "$uri"; then
        expected_pocket "$pocket" ||
            fail 'found an Ubuntu binary target for an unexpected suite; leaving sources unchanged'
        if native_package_target "$target_arch"; then has_ubuntu=true; fi
    elif native_package_target "$target_arch" && expected_pocket "$pocket"; then
        has_other_resolute=true
    fi
done <<< "$configured"

valid_runner_mirrors() {
    [[ -f $mirror_file && ! -L $mirror_file && -s $mirror_file ]] || return 1
    # The runner image writes an ordered list of public Ubuntu mirrors, optionally with priorities.
    awk -v arch="$arch" '
        /^[[:space:]]*($|#)/ { next }
        NF > 2 || (NF == 2 && $2 !~ /^priority:[0-9]+$/) { exit 1 }
        arch == "amd64" && $1 ~ /^https?:\/\/([a-z0-9.-]+\.)?(archive|security)\.ubuntu\.com\/ubuntu\/?$/ { count++; next }
        arch == "arm64" && $1 ~ /^https?:\/\/ports\.ubuntu\.com\/ubuntu-ports\/?$/ { count++; next }
        { exit 1 }
        END { if (!count) exit 1 }
    ' "$mirror_file"
}

restore_default_source() {
    local method archive_uri=$archive security_uri=$security
    method='official Ubuntu archive and security endpoints'
    if valid_runner_mirrors; then
        archive_uri="mirror+file:$mirror_file"
        security_uri=$archive_uri
        method='runner Ubuntu mirror list'
    fi
    sudo tee "$source_file" >/dev/null <<SOURCES
Types: deb
URIs: $archive_uri
Suites: resolute resolute-updates resolute-backports
Components: main restricted universe multiverse
Signed-By: $keyring

Types: deb
URIs: $security_uri
Suites: resolute-security
Components: main restricted universe multiverse
Signed-By: $keyring
SOURCES
    echo "Browser APT preflight: restored $state default source using $method and the Ubuntu archive keyring"
}

refresh() {
    # Strict mode rejects partial acquisitions; quiet output avoids logging credentials in mirror errors.
    # After a failed try, the runner's next mirror goes first in its list, so where the source
    # uses that list the next try does not ask the same slow mirror. A refresh installs nothing,
    # so there is no package operation to repair.
    sudo env CI_RETRY_CLEANUP=scripts/ci-apt-next-mirror.sh scripts/ci-retry.sh "$1" 90 bash -c 'apt-get -o APT::Update::Error-Mode=any update >/dev/null 2>&1' ||
        fail 'strict APT refresh failed after bounded retries; Playwright dependency installation did not start'
}

if command -v gpgv >/dev/null; then
    verifier=(gpgv --keyring "$keyring")
elif command -v gpg >/dev/null; then
    # The runner includes GnuPG even when APT uses a different verifier.
    verify_home=$(mktemp -d)
    trap 'rm -rf -- "$verify_home"' EXIT
    verifier=(gpg --no-options --homedir "$verify_home" --batch --no-default-keyring
        --keyring "$keyring" --no-auto-key-retrieve --verify)
else
    fail 'no OpenPGP verifier available for Ubuntu Release signatures'
fi

read_ubuntu_indexes() {
    local indexes type target_arch pocket origin codename trusted component filename suffix prefix
    indexes=$(apt-get indextargets \
        --format '$(CREATED_BY)|$(ARCHITECTURE)|$(RELEASE)|$(ORIGIN)|$(CODENAME)|$(TRUSTED)|$(COMPONENT)|$(FILENAME)' \
        2>/dev/null) || fail 'could not read acquired APT package indexes'
    ubuntu_index=false
    main=false
    universe=false
    declare -A verified_releases=()
    while IFS='|' read -r type target_arch pocket origin codename trusted component filename; do
        [[ $type == Packages && $origin == Ubuntu ]] && native_package_target "$target_arch" || continue
        [[ $codename == resolute ]] || fail 'acquired Ubuntu package indexes for an unexpected release'
        [[ $trusted == yes && -s $filename ]] && expected_pocket "$pocket" || continue

        # APT checks package-index hashes, but Trusted: yes alone does not establish who
        # signed the Release. APT stores an index and its Release under the same URI prefix.
        suffix="_${component}_binary-${target_arch}_Packages"
        case "$filename" in
            *"$suffix"|*"$suffix".*) prefix=${filename%"$suffix"*} ;;
            *) fail 'unexpected Ubuntu package index filename' ;;
        esac
        if [[ ! ${verified_releases[$prefix]+verified} ]]; then
            if [[ -f ${prefix}_InRelease ]]; then
                "${verifier[@]}" "${prefix}_InRelease" >/dev/null 2>&1 ||
                    fail 'Ubuntu InRelease signature did not verify with the archive keyring'
            else
                "${verifier[@]}" "${prefix}_Release.gpg" "${prefix}_Release" >/dev/null 2>&1 ||
                    fail 'Ubuntu Release signature did not verify with the archive keyring'
            fi
            verified_releases[$prefix]=true
        fi
        ubuntu_index=true
        case "$component" in
            main|universe)
                if [[ ${!component} == false ]]; then
                    printf 'Browser APT preflight: authenticated %s Packages architecture=%s\n' "$component" "$target_arch"
                fi
                printf -v "$component" '%s' true
                ;;
        esac
    done <<< "$indexes"
}

require_browser_indexes() {
    [[ $main == true && $universe == true ]] ||
        fail "strict refresh did not produce both authenticated Ubuntu resolute package indexes (main=$main, universe=$universe; eligible architectures:$native_target_arches)"
    echo 'Browser APT preflight: strict refresh verified authenticated Ubuntu resolute main and universe package indexes'
}

refresh_tries=3
if [[ $has_ubuntu == true ]]; then
    echo 'Browser APT preflight: enabled Ubuntu package targets found; preserving sources'
elif [[ $state != nonempty ]]; then
    if [[ $has_other_resolute == true ]]; then
        echo 'Browser APT preflight: checking whether other enabled resolute targets are Ubuntu'
        # Reserve one of the three refresh attempts to identify ambiguous sources.
        refresh 1
        refresh_tries=2
        read_ubuntu_indexes
        if [[ $ubuntu_index == true ]]; then
            echo 'Browser APT preflight: authenticated a custom Ubuntu source; preserving sources'
            require_browser_indexes
            exit 0
        fi
        echo 'Browser APT preflight: other resolute targets did not supply Ubuntu indexes'
    fi
    restore_default_source
elif [[ $has_other_resolute == true ]]; then
    echo 'Browser APT preflight: preserving custom sources and checking their Ubuntu signatures'
else
    fail 'no enabled native Ubuntu package targets and the default source is nonempty; refusing to overwrite it'
fi

refresh "$refresh_tries"
read_ubuntu_indexes
require_browser_indexes
