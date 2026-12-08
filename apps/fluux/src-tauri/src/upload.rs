//! Native XEP-0363 HTTP upload with optional AES-256-GCM media encryption
//! (XEP-0454).
//!
//! The WebView invokes `upload_file` with the file bytes as Tauri's RAW IPC
//! body. This replaces the `@tauri-apps/plugin-http` upload path, whose JS
//! shim converts the whole body into a plain number array
//! (`Array.from(new Uint8Array(buffer))`) and JSON-serializes it through
//! `invoke` — ~20ms of main-thread blocking per MB, i.e. a full ~1s UI freeze
//! for a 40MB attachment. The raw IPC body is a single memcpy instead.
//!
//! Metadata rides in invoke headers (raw-body invokes carry no JSON args),
//! each value base64-encoded UTF-8 (see `invoke_headers`):
//! - `x-put-url`: XEP-0363 slot PUT URL
//! - `x-content-type`: Content-Type for the PUT
//! - `x-encrypt`: "1" to AES-256-GCM-encrypt the bytes before upload
//! - `x-upload-id`: opaque id echoed in progress events
//! - `x-extra-headers`: JSON object of extra PUT headers from the slot
//!
//! Progress is emitted as `fluux://upload-progress` events (`{id, sent,
//! total}`), at most once per integer percent. `cancel_upload` stops an upload
//! by its `x-upload-id`. Encryption matches
//! `MediaEncryption.encryptFile` on the web path: fresh 32-byte key +
//! 12-byte IV per call, 128-bit auth tag appended to the ciphertext.

use crate::invoke_headers;
use aes_gcm::aead::{Aead, Generate};
use aes_gcm::{Aes256Gcm, Key, KeyInit, Nonce};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::Serialize;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tauri::http::HeaderMap;
use tauri::ipc::InvokeBody;
use tauri::Emitter;
use tokio::sync::{watch, Notify};

const PROGRESS_EVENT: &str = "fluux://upload-progress";
/// How long an upload may move no bytes and get no reply before it fails. There
/// is no limit on the whole transfer, so a large file on a slow link finishes.
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const CHUNK_BYTES: usize = 64 * 1024;
/// Matched by `tauriUpload.ts`, which shows a translated message for it.
const TIMED_OUT: &str = "Upload timed out";
const CANCELLED: &str = "Upload cancelled";

static CANCEL_SIGNALS: LazyLock<Mutex<HashMap<String, Arc<Notify>>>> =
    LazyLock::new(Mutex::default);

fn cancel_signals() -> std::sync::MutexGuard<'static, HashMap<String, Arc<Notify>>> {
    CANCEL_SIGNALS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn cancel_signal(upload_id: &str) -> Arc<Notify> {
    cancel_signals()
        .entry(upload_id.to_string())
        .or_default()
        .clone()
}

/// Parsed invoke-header metadata for one upload.
#[derive(Debug, PartialEq)]
pub struct UploadArgs {
    pub put_url: String,
    pub content_type: String,
    pub encrypt: bool,
    pub upload_id: String,
    pub extra_headers: Vec<(String, String)>,
}

/// AES-GCM key/IV returned to the WebView when `x-encrypt: 1`.
/// Base64 so it survives JSON; the JS side decodes back to `Uint8Array`.
#[derive(Serialize)]
pub struct UploadResponse {
    pub key: Option<String>,
    pub iv: Option<String>,
}

#[derive(Serialize, Clone)]
struct ProgressPayload {
    id: String,
    sent: u64,
    total: u64,
}

const COMMAND: &str = "upload_file";

/// Extract upload metadata from invoke headers. Pure, unit-tested.
pub fn parse_upload_args(headers: &HeaderMap) -> Result<UploadArgs, String> {
    let extra_json = invoke_headers::optional(headers, COMMAND, "x-extra-headers")?
        .unwrap_or_else(|| "{}".to_string());
    let extra: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&extra_json)
        .map_err(|e| format!("upload_file: invalid `x-extra-headers` JSON: {e}"))?;
    let extra_headers = extra
        .into_iter()
        .map(|(k, v)| match v {
            serde_json::Value::String(s) => Ok((k, s)),
            other => Err(format!("upload_file: extra header `{k}` must be a string, got {other}")),
        })
        .collect::<Result<Vec<_>, String>>()?;

    Ok(UploadArgs {
        put_url: invoke_headers::required(headers, COMMAND, "x-put-url")?,
        content_type: invoke_headers::required(headers, COMMAND, "x-content-type")?,
        encrypt: invoke_headers::required(headers, COMMAND, "x-encrypt")? == "1",
        upload_id: invoke_headers::required(headers, COMMAND, "x-upload-id")?,
        extra_headers,
    })
}

/// One AES-256-GCM encryption result. Key + IV are one-shot — never reuse.
pub struct EncryptedUpload {
    /// Ciphertext with the 128-bit auth tag appended (WebCrypto-compatible).
    pub ciphertext: Vec<u8>,
    pub key: [u8; 32],
    pub iv: [u8; 12],
}

/// Encrypt file bytes with a fresh AES-256-GCM key and IV.
///
/// Mirrors the WebCrypto path (`MediaEncryption.encryptFile`): the returned
/// ciphertext has the 128-bit auth tag appended, and key/IV are one-shot —
/// generated here, never accepted from a caller, so nonce reuse is
/// impossible by construction.
pub fn encrypt_for_upload(plaintext: &[u8]) -> Result<EncryptedUpload, String> {
    let key = Key::<Aes256Gcm>::generate();
    let nonce = Nonce::generate();
    let cipher = Aes256Gcm::new(&key);
    let ciphertext = cipher
        .encrypt(&nonce, plaintext)
        .map_err(|_| "upload_file: AES-GCM encryption failed".to_string())?;
    Ok(EncryptedUpload {
        ciphertext,
        key: key.into(),
        iv: nonce.into(),
    })
}

/// Resolves once `idle` passes without `activity`. The sender lives in the
/// request body, so once it is gone only the reply is left to wait for.
async fn stalled(mut activity: watch::Receiver<()>, idle: Duration) {
    loop {
        match tokio::time::timeout(idle, activity.changed()).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => return tokio::time::sleep(idle).await,
            Err(_) => return,
        }
    }
}

/// PUT `bytes` to the slot URL, calling `on_progress(sent, total)` once per
/// integer-percent step. Dropping the future closes the connection.
async fn put(
    args: &UploadArgs,
    bytes: Vec<u8>,
    idle: Duration,
    mut on_progress: impl FnMut(u64, u64) + Send + 'static,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .build()
        .map_err(|e| format!("upload_file: failed to build HTTP client: {e}"))?;

    let total = bytes.len() as u64;
    let (activity, watched) = watch::channel(());
    let mut last_percent = 0;
    let chunks = futures_util::stream::unfold(0, move |sent: usize| {
        let chunk = bytes
            .get(sent..)
            .filter(|rest| !rest.is_empty())
            .map(|rest| rest[..rest.len().min(CHUNK_BYTES)].to_vec());
        let next = chunk.map(|chunk| {
            let sent = sent + chunk.len();
            let _ = activity.send(());
            let percent = (sent as u64 * 100).checked_div(total).unwrap_or(100);
            if percent > last_percent {
                last_percent = percent;
                on_progress(sent as u64, total);
            }
            (Ok::<_, std::io::Error>(chunk), sent)
        });
        std::future::ready(next)
    });

    let mut request = client
        .put(&args.put_url)
        .header("Content-Type", &args.content_type)
        // A streamed body has no length of its own, and upload services require one.
        .header("Content-Length", total)
        .body(reqwest::Body::wrap_stream(chunks));
    for (name, value) in &args.extra_headers {
        request = request.header(name, value);
    }

    let response = tokio::select! {
        response = request.send() => response.map_err(|e| format!("upload_file: PUT request failed: {e}"))?,
        () = stalled(watched, idle) => return Err(TIMED_OUT.to_string()),
    };
    if !response.status().is_success() {
        return Err(format!("Upload failed: {}", response.status().as_u16()));
    }
    Ok(())
}

/// Run `work` unless `cancel_upload(upload_id)` is called first, which drops it.
async fn cancellable<T>(
    upload_id: &str,
    work: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let cancel = cancel_signal(upload_id);
    let result = tokio::select! {
        // A cancel that arrived first leaves a stored permit; it wins.
        biased;
        () = cancel.notified() => Err(CANCELLED.to_string()),
        result = work => result,
    };
    cancel_signals().remove(upload_id);
    result
}

/// Stop the upload with this id. The cancel may be handled before its
/// `upload_file` call starts, so it is kept until that call picks it up.
#[tauri::command]
pub async fn cancel_upload(upload_id: String) {
    cancel_signal(&upload_id).notify_one();
}

/// Upload a file to an XEP-0363 slot, optionally AES-256-GCM-encrypting it
/// first. File bytes arrive as the raw IPC body — do NOT route uploads
/// through `@tauri-apps/plugin-http`, whose number-array marshaling blocks
/// the WebView main thread for ~1s on large files.
#[tauri::command]
pub async fn upload_file(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<UploadResponse, String> {
    let args = parse_upload_args(request.headers())?;
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => {
            return Err("upload_file: expected raw body, got JSON — invoke with an ArrayBuffer/Uint8Array payload".to_string())
        }
    };

    cancellable(&args.upload_id, async {
        let encrypt = args.encrypt;
        // Encryption is CPU work, kept off the async workers.
        let (payload, response) = tauri::async_runtime::spawn_blocking(move || {
            if !encrypt {
                return Ok((
                    bytes,
                    UploadResponse {
                        key: None,
                        iv: None,
                    },
                ));
            }
            let encrypted = encrypt_for_upload(&bytes)?;
            Ok::<_, String>((
                encrypted.ciphertext,
                UploadResponse {
                    key: Some(BASE64.encode(encrypted.key)),
                    iv: Some(BASE64.encode(encrypted.iv)),
                },
            ))
        })
        .await
        .map_err(|e| format!("upload_file: task join error: {e}"))??;

        let id = args.upload_id.clone();
        put(&args, payload, IDLE_TIMEOUT, move |sent, total| {
            let _ = app.emit(
                PROGRESS_EVENT,
                ProgressPayload {
                    id: id.clone(),
                    sent,
                    total,
                },
            );
        })
        .await?;
        Ok(response)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::Payload;
    use aes_gcm::Key;
    use crate::invoke_headers::test_support::encoded_headers as headers;

    #[test]
    fn parse_upload_args_reads_all_fields() {
        let map = headers(&[
            ("x-put-url", "https://up.example.com/slot/1"),
            ("x-content-type", "image/jpeg"),
            ("x-encrypt", "1"),
            ("x-upload-id", "abc-123"),
            ("x-extra-headers", r#"{"Authorization":"Bearer t"}"#),
        ]);
        let args = parse_upload_args(&map).unwrap();
        assert_eq!(
            args,
            UploadArgs {
                put_url: "https://up.example.com/slot/1".into(),
                content_type: "image/jpeg".into(),
                encrypt: true,
                upload_id: "abc-123".into(),
                extra_headers: vec![("Authorization".into(), "Bearer t".into())],
            }
        );
    }

    #[test]
    fn parse_upload_args_decodes_non_latin1_url_and_extra_headers() {
        let map = headers(&[
            ("x-put-url", "https://up.example.com/slot/7/Отчёт%20за май.pdf"),
            ("x-content-type", "application/pdf"),
            ("x-encrypt", "0"),
            ("x-upload-id", "id-7"),
            ("x-extra-headers", r#"{"X-Upload-Note":"файл"}"#),
        ]);
        let args = parse_upload_args(&map).unwrap();
        assert_eq!(args.put_url, "https://up.example.com/slot/7/Отчёт%20за май.pdf");
        assert_eq!(args.extra_headers, vec![("X-Upload-Note".into(), "файл".into())]);
    }

    #[test]
    fn parse_upload_args_defaults_extra_headers_and_plain_mode() {
        let map = headers(&[
            ("x-put-url", "https://up.example.com/slot/2"),
            ("x-content-type", "application/pdf"),
            ("x-encrypt", "0"),
            ("x-upload-id", "id-2"),
        ]);
        let args = parse_upload_args(&map).unwrap();
        assert!(!args.encrypt);
        assert!(args.extra_headers.is_empty());
    }

    #[test]
    fn parse_upload_args_rejects_missing_url() {
        let map = headers(&[("x-content-type", "image/png")]);
        let err = parse_upload_args(&map).unwrap_err();
        assert!(err.contains("x-put-url"), "unexpected error: {err}");
    }

    #[test]
    fn encrypt_for_upload_appends_tag_and_roundtrips() {
        let plaintext = b"attachment bytes".to_vec();
        let encrypted = encrypt_for_upload(&plaintext).unwrap();

        // WebCrypto-compatible shape: ciphertext || 16-byte GCM tag.
        assert_eq!(encrypted.ciphertext.len(), plaintext.len() + 16);

        let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(encrypted.key));
        let decrypted = cipher
            .decrypt(
                (&encrypted.iv).into(),
                Payload { msg: encrypted.ciphertext.as_slice(), aad: &[] },
            )
            .unwrap();
        assert_eq!(decrypted, plaintext);
    }

    #[test]
    fn encrypt_for_upload_generates_fresh_key_and_iv() {
        let a = encrypt_for_upload(b"x").unwrap();
        let b = encrypt_for_upload(b"x").unwrap();
        assert_ne!(a.key, b.key);
        assert_ne!(a.iv, b.iv);
    }

    /// A loopback upload service: reports the request it received, never
    /// replies unless `reply` is set, and reports when the client hangs up.
    async fn upload_service(
        reply: Option<&'static str>,
        expected_body: &'static [u8],
    ) -> (UploadArgs, tokio::sync::mpsc::UnboundedReceiver<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        crate::tls::init_crypto_provider();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/slot/photo.jpg", listener.local_addr().unwrap());
        let (events, received) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 4096];
            while !request.ends_with(expected_body) {
                let n = socket.read(&mut buffer).await.unwrap();
                assert!(n > 0, "client hung up before sending the body");
                request.extend_from_slice(&buffer[..n]);
            }
            events
                .send(String::from_utf8_lossy(&request).to_lowercase())
                .unwrap();
            if let Some(reply) = reply {
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
            while !matches!(socket.read(&mut buffer).await, Ok(0) | Err(_)) {}
            let _ = events.send("closed".to_string());
        });
        let args = UploadArgs {
            put_url: url,
            content_type: "image/jpeg".into(),
            encrypt: false,
            upload_id: uuid::Uuid::new_v4().to_string(),
            extra_headers: vec![],
        };
        (args, received)
    }

    // Intent: upload services require the slot's declared size on the PUT.
    #[tokio::test]
    async fn put_declares_its_length_and_succeeds_on_a_reply() {
        let (args, mut received) = upload_service(
            Some("HTTP/1.1 201 Created\r\ncontent-length: 0\r\n\r\n"),
            b"photo bytes",
        )
        .await;

        let upload = put(&args, b"photo bytes".to_vec(), Duration::from_secs(5), |_, _| {});
        tokio::time::timeout(Duration::from_secs(5), upload).await.unwrap().unwrap();

        let request = received.recv().await.unwrap();
        assert!(request.contains("content-length: 11\r\n"), "{request}");
        assert!(!request.contains("transfer-encoding"), "{request}");
    }

    // Intent: a held upload ends on its own instead of waiting ten minutes.
    #[tokio::test]
    async fn put_gives_up_on_a_held_reply_and_closes_the_connection() {
        let (args, mut received) = upload_service(None, b"photo bytes").await;

        let upload = put(&args, b"photo bytes".to_vec(), Duration::from_millis(200), |_, _| {});
        // Bounded so that a lost timeout fails the test instead of hanging it.
        let result = tokio::time::timeout(Duration::from_secs(5), upload).await.unwrap();

        assert_eq!(result.unwrap_err(), "Upload timed out");
        received.recv().await.unwrap();
        assert_eq!(received.recv().await.unwrap(), "closed");
    }

    // Intent: Cancel stops the transfer itself, not only the spinner.
    #[tokio::test]
    async fn cancel_upload_closes_a_held_connection() {
        let (args, mut received) = upload_service(None, b"photo bytes").await;
        let id = args.upload_id.clone();
        let upload = tokio::spawn(async move {
            cancellable(
                &args.upload_id,
                put(
                    &args,
                    b"photo bytes".to_vec(),
                    Duration::from_secs(30),
                    |_, _| {},
                ),
            )
            .await
        });
        received.recv().await.unwrap();

        cancel_upload(id).await;

        let result = tokio::time::timeout(Duration::from_secs(5), upload).await.unwrap();
        assert_eq!(result.unwrap().unwrap_err(), "Upload cancelled");
        assert_eq!(received.recv().await.unwrap(), "closed");
    }

    // Intent: Cancel pressed before the native upload has started still holds.
    #[tokio::test]
    async fn a_cancel_that_arrives_first_stops_the_upload() {
        let id = uuid::Uuid::new_v4().to_string();
        cancel_upload(id.clone()).await;

        let result = cancellable(&id, async { Ok::<_, String>("sent") }).await;

        assert_eq!(result.unwrap_err(), "Upload cancelled");
    }

    // Intent: the limit is on a stall, so a slow upload that keeps moving is not cut.
    #[tokio::test(start_paused = true)]
    async fn an_upload_that_keeps_moving_is_not_stalled() {
        let (activity, watched) = watch::channel(());
        let started = tokio::time::Instant::now();
        let body = tokio::spawn(async move {
            for _ in 0..20 {
                tokio::time::sleep(Duration::from_secs(50)).await;
                activity.send(()).unwrap();
            }
        });

        stalled(watched, IDLE_TIMEOUT).await;

        // 20 steps of 50 s, then 60 s waiting for the reply.
        assert_eq!(started.elapsed().as_secs(), 1060);
        body.await.unwrap();
    }
}
