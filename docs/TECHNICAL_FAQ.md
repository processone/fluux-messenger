# Technical FAQ

## How do I use a self-signed certificate?

Fluux Messenger 0.19.1 and later can trust a self-signed certificate for an XMPP
account in the desktop (macOS, Windows, Linux), iPhone, and Android apps. This
works with Prosody and other XMPP servers over direct TLS or STARTTLS. It also
works when the server certificate was issued by a private CA that Fluux does not
already trust.

In 0.19.1, the review checks the certificate fingerprint and remembers the exact
certificate. On newer builds with server key pinning, the review instead checks
the SHA-256 fingerprint of the public key in the leaf certificate (its DER
SubjectPublicKeyInfo, or SPKI). The review field says which fingerprint to use.

1. Ask the administrator for the fingerprint through a trusted channel separate
   from the connection you’re checking. They can compute the **public key**
   fingerprint from the certificate file the XMPP server presents (not the CA’s
   certificate or the private key), and send only the hex digest:

   ```sh
   openssl x509 -in server-cert.pem -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256 -r
   ```

   For **0.19.1 only**, instead use `openssl x509 -in server-cert.pem -noout
   -fingerprint -sha256` and send the colon-separated digest after `=`.
2. Sign in as usual. If you need to specify the Prosody endpoint, turn on
   **Advanced mode** and enter `tcp://chat.example.org:5222` for STARTTLS or
   `tls://chat.example.org:5223` for direct TLS, using the host and port your
   administrator gave you. The certificate must be valid for your account’s XMPP
   domain, even if the server field names a different host.
3. If Fluux can’t verify the certificate because it doesn’t recognize the issuer,
   select **Review certificate**. If the administrator’s key fingerprint doesn’t match,
   cancel and ask them to check it. On desktop and phones you can leave the field blank,
   but doing so trusts the shown key without independently checking the server’s identity.
   Read the warning before selecting **Trust and retry**.

Fluux saves trust only after a fresh handshake proves the exact leaf that you reviewed.
You don’t need to lower your minimum connection level; the connection must still
meet it. Fluux won’t approve an expired certificate or one with the wrong name.

When upgrading an existing certificate pin, connect from the updated app while the
original certificate is still valid and served. This lets Fluux save its key without
prompting. If the certificate was already replaced, **Certificate changed** means
Fluux can’t identify the key from the old certificate fingerprint: review the key
once. Once a key is saved, a valid certificate renewal with that same key doesn’t
prompt. If you see **Server key changed**, confirm the new key fingerprint with the
administrator before retrying. Renewing a certificate doesn’t replace a compromised key.

To remove saved trust, choose **Forget server key** (or **Forget certificate** for a
legacy pin) in **Settings → Profile → Account** or the sign-in warning. The next
sign-in uses the usual certificate checks.

**Web and WebSocket:** This review doesn’t apply to `wss://`. On the web, use a
`wss://` endpoint with a certificate your browser trusts. A native account with a
saved pin must use direct TLS or STARTTLS even if the webview trusts the endpoint.

See [Connection schemes](CONNECTION.md#server-field-formats) for server address
formats and [TLS trust policy](TLS_TRUST_POLICY.md#certificates-you-trust) for
details on what Fluux checks.
