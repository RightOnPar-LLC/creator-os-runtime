//! FreeSWITCH Event Socket (ESL) client — the real link between
//! FreeSWITCH and the Call Service.
//!
//! Protocol (mod_event_socket, plain text, one TCP connection):
//!   server: `Content-Type: auth/request`
//!   client: `auth <password>`
//!   server: `Content-Type: command/reply` / `Reply-Text: +OK accepted`
//!   client: `events plain CHANNEL_CREATE CHANNEL_ANSWER CHANNEL_HANGUP`
//!   server: `Content-Type: command/reply` / `Reply-Text: +OK`
//!   then, interleaved on the same connection:
//!     - `Content-Type: text/event-plain` + `Content-Length: N` + the
//!       event headers as body text (NOT block headers)
//!     - `Content-Type: api/response` replies to `api ...` commands
//!
//! One reader task owns the read half and dispatches: channel events go
//! to an mpsc channel, api replies go to the pending command's oneshot.
//! Commands (`api uuid_kill <uuid>` etc.) take the write-half lock, send,
//! and wait on the oneshot with a timeout. This is the whole ESL surface
//! the service needs; nothing is stubbed.
//!
//! The password is read from a file (mode 0600, owned by the service user)
//! and never logged. If FreeSWITCH is down at startup the client retries
//! forever in the background — the service still answers NATS while the
//! ESL link is down, and the link comes up when FreeSWITCH does.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, Mutex};

/// A FreeSWITCH channel event we care about.
#[derive(Debug, Clone)]
pub struct ChannelEvent {
    /// FreeSWITCH channel uuid (Unique-ID header).
    pub fs_uuid: String,
    /// CHANNEL_CREATE / CHANNEL_ANSWER / CHANNEL_HANGUP.
    pub name: String,
    /// Caller number (Caller-Caller-ID-Number).
    pub caller: String,
    /// Destination number (Caller-Destination-Number).
    pub destination: String,
}

pub struct EslClient {
    write: Arc<Mutex<tokio::net::tcp::OwnedWriteHalf>>,
    pending: Arc<Mutex<Option<oneshot::Sender<String>>>>,
}

impl EslClient {
    /// Connect + auth + subscribe. Retries forever (5s backoff) until the
    /// link is up; returns the client and the event receiver.
    pub async fn connect(
        addr: String,
        password: String,
    ) -> (Arc<Self>, mpsc::Receiver<ChannelEvent>) {
        let (tx, rx) = mpsc::channel::<ChannelEvent>(64);
        loop {
            match Self::connect_once(&addr, &password, tx.clone()).await {
                Ok(client) => {
                    println!("[call-service] ESL connected to {addr}");
                    return (Arc::new(client), rx);
                }
                Err(e) => {
                    eprintln!("[call-service] ESL connect failed ({addr}): {e}; retrying in 5s");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }
        }
    }

    async fn connect_once(
        addr: &str,
        password: &str,
        tx: mpsc::Sender<ChannelEvent>,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let stream = TcpStream::connect(addr).await?;
        let (read_half, write_half) = stream.into_split();
        let mut reader = BufReader::new(read_half);
        let write = Arc::new(Mutex::new(write_half));
        let pending: Arc<Mutex<Option<oneshot::Sender<String>>>> =
            Arc::new(Mutex::new(None));

        // 1. read auth/request, send auth
        let (headers, _) = read_block(&mut reader).await?;
        if headers.get("content-type").map(|s| s.as_str()) != Some("auth/request") {
            return Err(format!("unexpected first ESL block: {headers:?}").into());
        }
        {
            let mut w = write.lock().await;
            w.write_all(format!("auth {password}\n\n").as_bytes()).await?;
            w.flush().await?;
        }
        let (headers, _) = read_block(&mut reader).await?;
        let reply = headers
            .get("reply-text")
            .cloned()
            .unwrap_or_default();
        if !reply.starts_with("+OK") {
            return Err(format!("ESL auth rejected: {reply}").into());
        }

        // 2. subscribe to channel events
        {
            let mut w = write.lock().await;
            w.write_all(
                b"events plain CHANNEL_CREATE CHANNEL_ANSWER CHANNEL_HANGUP\n\n",
            )
            .await?;
            w.flush().await?;
        }
        let (headers, _) = read_block(&mut reader).await?;
        let reply = headers
            .get("reply-text")
            .cloned()
            .unwrap_or_default();
        if !reply.starts_with("+OK") {
            return Err(format!("ESL events subscription rejected: {reply}").into());
        }

        // 3. reader task: dispatch events vs api replies
        let pending_r = pending.clone();
        tokio::spawn(async move {
            loop {
                match read_block(&mut reader).await {
                    Ok((headers, body)) => {
                        let ctype = headers
                            .get("content-type")
                            .cloned()
                            .unwrap_or_default();
                        if ctype == "text/event-plain" {
                            // event-plain: the event headers are in the BODY
                            // text, not the block headers (which carry only
                            // Content-Type / Content-Length). Parse the body
                            // before dispatching.
                            let mut ev: HashMap<String, String> = HashMap::new();
                            for line in body.lines() {
                                if line.is_empty() {
                                    break;
                                }
                                if let Some((k, v)) = line.split_once(':') {
                                    ev.insert(
                                        k.trim().to_lowercase(),
                                        v.trim().to_string(),
                                    );
                                }
                            }
                            if let Some(ev) = parse_channel_event(&ev) {
                                if tx.send(ev).await.is_err() {
                                    return;
                                }
                            }
                        } else if ctype == "api/response" {
                            let mut slot = pending_r.lock().await;
                            if let Some(s) = slot.take() {
                                let _ = s.send(body);
                            }
                        }
                        // command/reply and anything else: ignore
                    }
                    Err(e) => {
                        eprintln!("[call-service] ESL read error: {e}; link down");
                        return;
                    }
                }
            }
        });

        Ok(Self { write, pending })
    }

    /// Run a FreeSWITCH api command (e.g. `uuid_kill <uuid>`). Returns the
    /// raw api/response body.
    pub async fn api(&self, command: &str) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let (tx, rx) = oneshot::channel::<String>();
        {
            let mut slot = self.pending.lock().await;
            *slot = Some(tx);
        }
        {
            let mut w = self.write.lock().await;
            w.write_all(format!("api {command}\n\n").as_bytes()).await?;
            w.flush().await?;
        }
        match tokio::time::timeout(Duration::from_secs(5), rx).await {
            Ok(Ok(body)) => Ok(body),
            Ok(Err(_)) => Err("ESL api reply channel closed".into()),
            Err(_) => {
                let mut slot = self.pending.lock().await;
                *slot = None;
                Err("ESL api timed out".into())
            }
        }
    }
}

/// Read one ESL block: headers (`Name: value` lines) until a blank line,
/// then `Content-Length` bytes of body (may be empty).
async fn read_block(
    reader: &mut BufReader<tokio::net::tcp::OwnedReadHalf>,
) -> Result<(HashMap<String, String>, String), Box<dyn std::error::Error + Send + Sync>> {
    let mut headers = HashMap::new();
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            return Err("ESL connection closed".into());
        }
        let trimmed = line.trim_end_matches(|c| c == '\r' || c == '\n');
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            headers.insert(k.trim().to_lowercase(), v.trim().to_string());
        }
    }
    let len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; len];
    if len > 0 {
        use tokio::io::AsyncReadExt;
        reader.read_exact(&mut body).await?;
    }
    Ok((headers, String::from_utf8_lossy(&body).into_owned()))
}

/// Pull the channel fields out of an event-plain header block. Returns None
/// for events we do not track.
fn parse_channel_event(headers: &HashMap<String, String>) -> Option<ChannelEvent> {
    let name = headers.get("event-name")?.to_string();
    if name != "CHANNEL_CREATE" && name != "CHANNEL_ANSWER" && name != "CHANNEL_HANGUP" {
        return None;
    }
    let fs_uuid = headers
        .get("unique-id")
        .or_else(|| headers.get("channel-call-uuid"))?
        .to_string();
    Some(ChannelEvent {
        fs_uuid,
        name,
        caller: headers
            .get("caller-caller-id-number")
            .cloned()
            .unwrap_or_default(),
        destination: headers
            .get("caller-destination-number")
            .cloned()
            .unwrap_or_default(),
    })
}
