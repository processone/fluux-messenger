# Technical FAQ

## How do I use a self-signed certificate?

Fluux Messenger 0.19.1 and later can trust a self-signed certificate for an XMPP
account in the desktop (macOS, Windows, Linux), iPhone, and Android apps. This
works with Prosody and other XMPP servers over direct TLS or STARTTLS. It also
works when the server certificate was issued by a private CA that Fluux does not
already trust.

1. Ask your server administrator for the **SHA-256 fingerprint of the XMPP
   server certificate**, not the CA certificate. Get it through a trusted channel
   separate from the connection you're checking. On the server, the administrator
   can run this on the certificate file that Prosody presents (not the private key):

   ```sh
   openssl x509 -in server-cert.pem -noout -fingerprint -sha256
   ```

   Ask the administrator to send only the colon-separated digest after `=`, not
   the whole output line.

2. Sign in as usual. If you need to specify the Prosody endpoint, turn on
   **Advanced mode** and enter `tcp://chat.example.org:5222` for STARTTLS or
   `tls://chat.example.org:5223` for direct TLS, using the host and port your
   administrator gave you. The certificate must be valid for your account's XMPP
   domain, even if the server field names a different host.
3. If Fluux can't verify the certificate because it doesn't recognize the issuer,
   select **Review certificate** in the sign-in warning. Paste the administrator's
   fingerprint and select **Trust and retry** once it matches. If it doesn't
   match, cancel and ask your administrator to check it. Desktop allows an empty
   field, but don't skip the check. iPhone and Android require an exact match.

Fluux remembers that exact certificate for this account on this device after
successfully checking it on the retry. You don't need to lower your minimum
connection level to trust it. The connection must still meet the selected level.
Fluux won't let you approve an expired certificate or one with the wrong name.

If you see **Certificate changed**, sign-in stops. Confirm the new fingerprint
with your administrator before choosing **Review certificate** again. To remove
saved trust, choose **Forget certificate** in **Settings → Profile → Account** or
in the changed-certificate warning. The next sign-in uses the usual certificate
checks.

**Web and WebSocket:** Fluux's certificate review doesn't apply to `wss://`.
On the web, use a `wss://` endpoint with a certificate your browser trusts. In a
native app, an account with a saved certificate must use direct TLS or STARTTLS.
Fluux refuses WebSocket connections for that account even if the webview trusts
the endpoint's certificate.

See [Connection schemes](CONNECTION.md#server-field-formats) for server address
formats and [TLS trust policy](TLS_TRUST_POLICY.md#certificates-you-trust) for
details on what Fluux checks.
