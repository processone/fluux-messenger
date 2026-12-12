//! Process-wide TLS provider shared by reqwest, Tauri plugins and the XMPP proxy.

/// Install before any network client is created. Fail immediately if another
/// initializer has selected a provider, rather than silently changing the
/// production TLS policy according to which component makes the first request.
pub fn init_crypto_provider() {
    use std::sync::Once;
    static INIT: Once = Once::new();

    INIT.call_once(|| {
        #[cfg(all(
            feature = "production-tls",
            not(any(target_os = "ios", target_os = "android"))
        ))]
        let provider = rustls::crypto::aws_lc_rs::default_provider();
        // rustls deprecates ring's provider because ring has no post-quantum
        // key exchange. Mobile keeps ring as the process default even when
        // the numbered XMPP offer uses AWS-LC for hybrid key exchange.
        #[cfg(any(
            not(feature = "production-tls"),
            target_os = "ios",
            target_os = "android"
        ))]
        #[allow(deprecated)]
        let provider = rustls::crypto::ring::default_provider();

        provider
            .install_default()
            .expect("Fluux must install its TLS provider before creating network clients");
    });
}
