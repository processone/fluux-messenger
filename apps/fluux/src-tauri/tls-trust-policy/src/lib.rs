//! Explicit TLS policy for XMPP reporting and optional minimum enforcement.
//! IDs are from the IANA TLS registry; provider updates must not expand these lists.

#[cfg(feature = "certificate-pin")]
pub mod certificate_pin;

#[cfg(feature = "rustls-offer")]
pub mod rustls_offer;

pub const TLS12: u16 = 0x0303;
pub const TLS13: u16 = 0x0304;
pub const CLASSICAL_GROUPS: &[u16] = &[0x001d, 0x0017, 0x0018];
// Preference order matters when an adapter constructs a hybrid-only offer.
pub const HYBRID_GROUPS: &[u16] = &[0x11ec, 0x11eb];
pub const TLS12_SUITES: &[u16] = &[0xc02f, 0xc030, 0xcca8, 0xc02b, 0xc02c, 0xcca9];
pub const TLS13_SUITES: &[u16] = &[0x1301, 0x1302, 0x1303];
// RFC 10024 retires these drafts; retirement does not assert cryptanalytic breakage.
pub const RETIRED_GROUPS: &[u16] = &[0x6399, 0x639a];
// RFC 7465 Appendix A, using the corresponding IANA suite identifiers.
pub const RC4_SUITES: &[u16] = &[
    0x0003, 0x0004, 0x0005, 0x0017, 0x0018, 0x0020, 0x0024, 0x0028, 0x002b, 0x008a, 0x008e, 0x0092,
    0xc002, 0xc007, 0xc00c, 0xc011, 0xc016, 0xc033,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Identity {
    Verified,
    /// The person trusted this exact server certificate as shown to them, whether or not they checked its fingerprint.
    /// It ranks like `Verified`; the caller proves the pin match, name, dates and signature.
    Pinned,
    Bypassed,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Evidence {
    pub encrypted: bool,
    pub identity: Identity,
    pub version: Option<u16>,
    pub group: Option<u16>,
    pub suite: Option<u16>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    ClassicalTls12,
    ClassicalTls13,
    HybridTls13,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Plaintext,
    IdentityUnverified,
    Obsolete,
    Unknown,
    OutsideDefinedLevels,
    Ranked(Level),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Obsolete {
    RetiredGroup(u16),
    ProhibitedRc4Suite(u16),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Classification {
    pub status: Status,
    // Retain positive observations even when identity bypass wins the primary warning.
    pub obsolete: Vec<Obsolete>,
}

fn group_level(version: u16, group: u16) -> Option<Level> {
    match version {
        TLS12 if CLASSICAL_GROUPS.contains(&group) => Some(Level::ClassicalTls12),
        TLS13 if CLASSICAL_GROUPS.contains(&group) => Some(Level::ClassicalTls13),
        TLS13 if HYBRID_GROUPS.contains(&group) => Some(Level::HybridTls13),
        _ => None,
    }
}

fn suite_allowed(version: u16, suite: u16) -> bool {
    match version {
        TLS12 => TLS12_SUITES.contains(&suite),
        TLS13 => TLS13_SUITES.contains(&suite),
        _ => false,
    }
}

pub fn classify(evidence: Evidence) -> Classification {
    let mut obsolete = Vec::new();
    if evidence.encrypted {
        if let Some(group) = evidence.group.filter(|g| RETIRED_GROUPS.contains(g)) {
            obsolete.push(Obsolete::RetiredGroup(group));
        }
        if let Some(suite) = evidence.suite.filter(|s| RC4_SUITES.contains(s)) {
            obsolete.push(Obsolete::ProhibitedRc4Suite(suite));
        }
    }
    let status = if !evidence.encrypted {
        Status::Plaintext
    } else if evidence.identity == Identity::Bypassed {
        Status::IdentityUnverified
    } else if !obsolete.is_empty() {
        Status::Obsolete
    } else if !matches!(evidence.identity, Identity::Verified | Identity::Pinned) {
        Status::Unknown
    } else if let (Some(version), Some(group), Some(suite)) =
        (evidence.version, evidence.group, evidence.suite)
    {
        if suite_allowed(version, suite) {
            group_level(version, group)
                .map(Status::Ranked)
                .unwrap_or(Status::OutsideDefinedLevels)
        } else {
            Status::OutsideDefinedLevels
        }
    } else {
        Status::Unknown
    };
    Classification { status, obsolete }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Minimum {
    None,
    Level1,
    Level2,
    Level3,
}

impl Minimum {
    /// The numeric form stored per account and sent over IPC; 0 is No minimum.
    /// Any other value is unsupported and must fail closed, never mean No minimum.
    pub fn from_level(level: u8) -> Option<Self> {
        match level {
            0 => Some(Self::None),
            1 => Some(Self::Level1),
            2 => Some(Self::Level2),
            3 => Some(Self::Level3),
            _ => None,
        }
    }

    pub fn accepts(self, status: Status) -> bool {
        match (self, status) {
            (Self::None, _) => true,
            (Self::Level1, Status::Ranked(_)) => true,
            (Self::Level2, Status::Ranked(Level::ClassicalTls13 | Level::HybridTls13)) => true,
            (Self::Level3, Status::Ranked(Level::HybridTls13)) => true,
            _ => false,
        }
    }

    pub fn allows_version(self, version: u16) -> bool {
        match self {
            Self::None => true,
            Self::Level1 => version == TLS12 || version == TLS13,
            Self::Level2 | Self::Level3 => version == TLS13,
        }
    }

    pub fn allows_group(self, version: u16, group: u16) -> bool {
        if self == Self::None {
            return true;
        }
        group_level(version, group).is_some_and(|level| self.accepts(Status::Ranked(level)))
    }

    pub fn allows_suite(self, version: u16, suite: u16) -> bool {
        if self == Self::None {
            return true;
        }
        self.allows_version(version) && suite_allowed(version, suite)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn observed(version: Option<u16>, group: Option<u16>, suite: Option<u16>) -> Evidence {
        Evidence {
            encrypted: true,
            identity: Identity::Verified,
            version,
            group,
            suite,
        }
    }

    // The approved TLS level definitions own this matrix, not a provider's current defaults.
    #[test]
    fn approved_standard_ids_and_minimum_matrix() {
        let floors = [
            Minimum::None,
            Minimum::Level1,
            Minimum::Level2,
            Minimum::Level3,
        ];
        let cases: &[(u16, &[u16], &[u16], Level, [bool; 4])] = &[
            (
                0x0303,
                &[0x001d, 0x0017, 0x0018],
                &[0xc02f, 0xc030, 0xcca8, 0xc02b, 0xc02c, 0xcca9],
                Level::ClassicalTls12,
                [true, true, false, false],
            ),
            (
                0x0304,
                &[0x001d, 0x0017, 0x0018],
                &[0x1301, 0x1302, 0x1303],
                Level::ClassicalTls13,
                [true, true, true, false],
            ),
            (
                0x0304,
                &[0x11ec, 0x11eb],
                &[0x1301, 0x1302, 0x1303],
                Level::HybridTls13,
                [true, true, true, true],
            ),
        ];
        for &(version, groups, suites, level, accepted) in cases {
            for &group in groups {
                for &suite in suites {
                    let result = classify(observed(Some(version), Some(group), Some(suite)));
                    assert_eq!(
                        result,
                        Classification {
                            status: Status::Ranked(level),
                            obsolete: vec![]
                        }
                    );
                    for (floor, expected) in floors.into_iter().zip(accepted) {
                        assert_eq!(floor.accepts(result.status), expected);
                        assert_eq!(
                            floor.allows_version(version)
                                && floor.allows_group(version, group)
                                && floor.allows_suite(version, suite),
                            expected
                        );
                    }
                }
            }
        }
    }

    // The approved identity-line answer: a certificate the person trusted ranks exactly like a
    // verified one, so every level and minimum row matches; only a bypass stays unranked.
    #[test]
    fn a_pinned_identity_ranks_like_a_verified_one() {
        let combos = [
            (0x0303, 0x001d, 0xc02f),
            (0x0304, 0x0017, 0x1302),
            (0x0304, 0x11ec, 0x1301),
            (0x0304, 0x001d, 0x1304),
            (0x0304, 0x6399, 0x1301),
        ];
        for (version, group, suite) in combos {
            let verified = observed(Some(version), Some(group), Some(suite));
            let pinned = Evidence {
                identity: Identity::Pinned,
                ..verified
            };
            assert_eq!(classify(pinned), classify(verified));
        }
        let level2 = classify(Evidence {
            identity: Identity::Pinned,
            ..observed(Some(0x0304), Some(0x001d), Some(0x1301))
        });
        assert_eq!(level2.status, Status::Ranked(Level::ClassicalTls13));
        assert!(Minimum::Level2.accepts(level2.status));
        assert!(!Minimum::Level3.accepts(level2.status));
        let bypass = Evidence {
            identity: Identity::Bypassed,
            ..observed(Some(0x0304), Some(0x001d), Some(0x1301))
        };
        assert_eq!(classify(bypass).status, Status::IdentityUnverified);
    }

    // The approved distinction between unknown, outside-defined, and obsolete owns these negatives.
    #[test]
    fn incomplete_or_unlisted_evidence_never_ranks() {
        let base = observed(Some(0x0304), Some(0x001d), Some(0x1301));
        for evidence in [
            Evidence {
                version: None,
                ..base
            },
            Evidence {
                group: None,
                ..base
            },
            Evidence {
                suite: None,
                ..base
            },
            Evidence {
                identity: Identity::Unknown,
                ..base
            },
        ] {
            assert_eq!(classify(evidence).status, Status::Unknown);
        }
        for evidence in [
            observed(Some(0x0303), Some(0x11ec), Some(0xc02f)),
            observed(Some(0x0304), Some(0x0201), Some(0x1301)),
            observed(Some(0x0304), Some(0x001d), Some(0x1304)),
            observed(Some(0x0304), Some(0x001d), Some(0xc02f)),
            observed(Some(0x0303), Some(0x001d), Some(0x1301)),
            observed(Some(0x0302), Some(0x001d), Some(0xc02f)),
        ] {
            assert_eq!(classify(evidence).status, Status::OutsideDefinedLevels);
        }
        for status in [
            Status::Plaintext,
            Status::IdentityUnverified,
            Status::Obsolete,
            Status::Unknown,
            Status::OutsideDefinedLevels,
        ] {
            assert!(Minimum::None.accepts(status));
            for floor in [Minimum::Level1, Minimum::Level2, Minimum::Level3] {
                assert!(!floor.accepts(status));
            }
        }
    }

    // RFC 10024 and RFC 7465 Appendix A own the warning IDs, even with other measurements missing.
    #[test]
    fn observed_obsolete_algorithms_and_warning_precedence() {
        for group in [0x6399, 0x639a] {
            let evidence = observed(Some(0x0304), Some(group), None);
            let result = classify(evidence);
            assert_eq!(
                result,
                Classification {
                    status: Status::Obsolete,
                    obsolete: vec![Obsolete::RetiredGroup(group)]
                }
            );
            let bypass = classify(Evidence {
                identity: Identity::Bypassed,
                ..evidence
            });
            assert_eq!(bypass.status, Status::IdentityUnverified);
            assert_eq!(bypass.obsolete, result.obsolete);
        }
        for suite in [
            0x0003, 0x0004, 0x0005, 0x0017, 0x0018, 0x0020, 0x0024, 0x0028, 0x002b, 0x008a, 0x008e,
            0x0092, 0xc002, 0xc007, 0xc00c, 0xc011, 0xc016, 0xc033,
        ] {
            assert_eq!(
                classify(observed(None, None, Some(suite))),
                Classification {
                    status: Status::Obsolete,
                    obsolete: vec![Obsolete::ProhibitedRc4Suite(suite)]
                }
            );
        }
        let plaintext = classify(Evidence {
            encrypted: false,
            ..observed(Some(0x0304), Some(0x6399), Some(0x0005))
        });
        assert_eq!(
            plaintext,
            Classification {
                status: Status::Plaintext,
                obsolete: vec![]
            }
        );
    }

    // The stored-level contract: 0 to 3 map to the floors and nothing else does.
    #[test]
    fn stored_levels_decode_only_the_defined_floors() {
        assert_eq!(Minimum::from_level(0), Some(Minimum::None));
        assert_eq!(Minimum::from_level(1), Some(Minimum::Level1));
        assert_eq!(Minimum::from_level(2), Some(Minimum::Level2));
        assert_eq!(Minimum::from_level(3), Some(Minimum::Level3));
        assert_eq!(Minimum::from_level(4), None);
        assert_eq!(Minimum::from_level(u8::MAX), None);
    }

    // The accepted minimum contract forbids provider updates from adding new options under a floor.
    #[test]
    fn filters_reject_options_outside_the_floor() {
        for floor in [Minimum::Level1, Minimum::Level2, Minimum::Level3] {
            assert!(!floor.allows_version(0x0302));
            assert!(!floor.allows_group(0x0304, 0x6399));
            assert!(!floor.allows_group(0x0304, 0x0201));
            assert!(!floor.allows_suite(0x0304, 0x1304));
            assert!(!floor.allows_suite(0x0304, 0xc02f));
            assert!(!floor.allows_suite(0x0303, 0x1301));
        }
        assert!(Minimum::None.allows_version(0x0302));
        assert!(Minimum::None.allows_group(0x0304, 0x6399));
        assert!(Minimum::None.allows_suite(0x0303, 0x0005));
    }
}
