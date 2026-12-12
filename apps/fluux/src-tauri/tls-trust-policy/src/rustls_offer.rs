use crate::{Minimum, HYBRID_GROUPS};
use rustls::{
    crypto::{CryptoProvider, SupportedKxGroup},
    SupportedProtocolVersion,
};

/// The iPhone app and extension share protected snapshots across upgrades.
/// Change this value if their Level 3 offer or enforcement contract becomes incompatible.
pub const MOBILE_HYBRID_POLICY_VERSION: u8 = 1;

pub type Offer = (CryptoProvider, Vec<&'static SupportedProtocolVersion>);

/// Restrict the upstream offer without changing the verifier, RNG, or signature algorithms.
pub fn numbered(
    mut provider: CryptoProvider,
    groups: &[&'static dyn SupportedKxGroup],
    floor: Minimum,
) -> Option<Offer> {
    let versions: Vec<_> = rustls::ALL_VERSIONS
        .iter()
        .copied()
        .filter(|v| floor.allows_version(v.version.into()))
        .collect();
    provider.cipher_suites.retain(|suite| {
        versions
            .iter()
            .any(|v| floor.allows_suite(v.version.into(), suite.suite().into()))
    });
    provider.kx_groups = groups
        .iter()
        .copied()
        .filter(|group| {
            versions
                .iter()
                .any(|v| floor.allows_group(v.version.into(), group.name().into()))
        })
        .collect();
    provider.kx_groups.sort_by_key(|group| {
        HYBRID_GROUPS
            .iter()
            .position(|id| *id == u16::from(group.name()))
            .unwrap_or(usize::MAX)
    });
    (!provider.kx_groups.is_empty() && !provider.cipher_suites.is_empty())
        .then_some((provider, versions))
}

/// The mobile capability is checked for both the picker and enforcement, not inferred from
/// whether AWS-LC happens to be linked by a different dependency.
pub fn mobile(provider: CryptoProvider, floor: Minimum, level3_qualified: bool) -> Option<Offer> {
    if floor == Minimum::None {
        return Some((provider, rustls::DEFAULT_VERSIONS.to_vec()));
    }
    let mut groups = provider.kx_groups.clone();
    if let Some(hybrids) = level3_qualified.then(hybrid_groups).flatten() {
        groups.extend(hybrids);
    } else if floor == Minimum::Level3 {
        return None;
    }
    numbered(provider, &groups, floor)
}

fn hybrid_groups() -> Option<Vec<&'static dyn SupportedKxGroup>> {
    #[cfg(feature = "mobile-hybrid")]
    {
        HYBRID_GROUPS
            .iter()
            .map(|&id| {
                rustls::crypto::aws_lc_rs::ALL_KX_GROUPS
                    .iter()
                    .copied()
                    .find(|g| u16::from(g.name()) == id)
            })
            .collect()
    }
    #[cfg(not(feature = "mobile-hybrid"))]
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CLASSICAL_GROUPS;
    #[cfg(feature = "mobile-hybrid")]
    use crate::{TLS13, TLS13_SUITES};
    #[cfg(feature = "mobile-hybrid")]
    use std::sync::Arc;

    #[allow(deprecated)]
    fn ring() -> CryptoProvider {
        rustls::crypto::ring::default_provider()
    }

    fn group_ids(provider: &CryptoProvider) -> Vec<u16> {
        provider.kx_groups.iter().map(|g| g.name().into()).collect()
    }

    // FLM-1529: linked provider support is not qualification, and No minimum
    // must keep the original ring offer even in a qualified build.
    #[test]
    fn mobile_qualification_does_not_change_no_minimum_or_enable_level3_by_itself() {
        assert!(mobile(ring(), Minimum::Level3, false).is_none());
        for qualified in [false, true] {
            let (provider, versions) = mobile(ring(), Minimum::None, qualified).unwrap();
            assert_eq!(group_ids(&provider), group_ids(&ring()));
            assert_eq!(
                versions.iter().map(|v| v.version).collect::<Vec<_>>(),
                rustls::DEFAULT_VERSIONS
                    .iter()
                    .map(|v| v.version)
                    .collect::<Vec<_>>()
            );
        }
        let (provider, _) = mobile(ring(), Minimum::Level2, false).unwrap();
        assert_eq!(group_ids(&provider), group_ids(&ring()));
        assert!(group_ids(&provider)
            .iter()
            .all(|id| CLASSICAL_GROUPS.contains(id)));
        assert_eq!(
            mobile(ring(), Minimum::Level3, true).is_some(),
            cfg!(feature = "mobile-hybrid")
        );
    }

    // FLM-1529: use both final IDs in policy order and retain classical choices
    // for the lower floors; a provider update cannot widen the strict offer.
    #[cfg(feature = "mobile-hybrid")]
    #[test]
    fn qualified_numbered_offer_uses_the_locked_hybrid_groups() {
        let (strict, versions) = mobile(ring(), Minimum::Level3, true).unwrap();
        assert_eq!(group_ids(&strict), HYBRID_GROUPS);
        assert_eq!(
            versions
                .iter()
                .map(|v| u16::from(v.version))
                .collect::<Vec<_>>(),
            [TLS13]
        );
        let mut suites: Vec<u16> = strict
            .cipher_suites
            .iter()
            .map(|s| s.suite().into())
            .collect();
        suites.sort_unstable();
        assert_eq!(suites, TLS13_SUITES);
        assert!(
            rustls::ClientConfig::builder_with_provider(Arc::new(strict))
                .with_protocol_versions(&versions)
                .is_ok()
        );
        for floor in [Minimum::Level1, Minimum::Level2] {
            let (provider, _) = mobile(ring(), floor, true).unwrap();
            assert_eq!(
                group_ids(&provider),
                [HYBRID_GROUPS, &group_ids(&ring())].concat()
            );
        }
    }
}
