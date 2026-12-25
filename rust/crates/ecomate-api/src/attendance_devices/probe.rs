//! Node `probeTcp` (attendance-devices.service.ts): raw TCP connect
//! to the physical device, 3s timeout, destroy on connect. Error
//! strings mirror Node `net` messages (`err.message` is persisted
//! as `lastSyncError` and returned to the caller verbatim).
use std::io;
use std::time::Duration;
use tokio::net::TcpStream;

pub(super) const PROBE_TIMEOUT_MS: u64 = 3000;

/// Map a connect io error to the Node message shape:
/// `connect ECONNREFUSED 203.0.113.7:4370`, `connect ETIMEDOUT …`,
/// `connect EHOSTUNREACH …`, `connect ENETUNREACH …`.
pub(super) fn connect_error_message(err: &io::Error, addr: &str) -> String {
    let code = match err.kind() {
        io::ErrorKind::ConnectionRefused => "ECONNREFUSED",
        io::ErrorKind::TimedOut => "ETIMEDOUT",
        io::ErrorKind::HostUnreachable => "EHOSTUNREACH",
        io::ErrorKind::NetworkUnreachable => "ENETUNREACH",
        io::ErrorKind::ConnectionReset => "ECONNRESET",
        io::ErrorKind::ConnectionAborted => "ECONNABORTED",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::AddrNotAvailable => "EADDRNOTAVAIL",
        _ => return err.to_string(),
    };
    format!("connect {code} {addr}")
}

/// Probe host:port. Ok = TCP handshake completed (Node 'connect').
/// Err = Node-shaped message. DNS failure mirrors Node
/// `getaddrinfo ENOTFOUND <host>`; the 3s budget covers DNS+connect
/// (Node socket timeout starts at connect() call).
pub(super) async fn probe_tcp(host: &str, port: i32) -> Result<(), String> {
    let budget = Duration::from_millis(PROBE_TIMEOUT_MS);
    let timeout_msg = format!("Connection timed out after {PROBE_TIMEOUT_MS}ms");
    let attempt = async {
        let addrs: Vec<std::net::SocketAddr> =
            match tokio::net::lookup_host((host, port as u16)).await {
                Ok(it) => it.collect(),
                Err(_) => return Err(format!("getaddrinfo ENOTFOUND {host}")),
            };
        if addrs.is_empty() {
            return Err(format!("getaddrinfo ENOTFOUND {host}"));
        }
        // Node tries resolved addresses (happy-eyeballs family
        // fallback); sequential here, last error wins like Node's
        // AggregateError-free single-address path.
        let mut last: Option<String> = None;
        for addr in addrs {
            match TcpStream::connect(addr).await {
                Ok(stream) => {
                    drop(stream); // socket.destroy()
                    return Ok(());
                }
                Err(e) => last = Some(connect_error_message(&e, &addr.to_string())),
            }
        }
        Err(last.unwrap_or_else(|| "Connection failed".to_string()))
    };
    match tokio::time::timeout(budget, attempt).await {
        Ok(r) => r,
        Err(_) => Err(timeout_msg),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn probe_connects_to_listening_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = i32::from(listener.local_addr().unwrap().port());
        assert!(probe_tcp("127.0.0.1", port).await.is_ok());
    }

    #[tokio::test]
    async fn probe_refused_is_node_shaped() {
        // Bind then drop to get a (near-certainly) closed port.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = i32::from(listener.local_addr().unwrap().port());
        drop(listener);
        let err = probe_tcp("127.0.0.1", port).await.unwrap_err();
        assert_eq!(err, format!("connect ECONNREFUSED 127.0.0.1:{port}"));
    }

    // No live-DNS test: sandbox resolvers may wildcard-resolve
    // .invalid, making ENOTFOUND environment-dependent. The
    // message shape is covered by construction in probe_tcp.

    #[test]
    fn error_mapping() {
        let e = io::Error::from(io::ErrorKind::TimedOut);
        assert_eq!(
            connect_error_message(&e, "10.0.0.1:4370"),
            "connect ETIMEDOUT 10.0.0.1:4370"
        );
    }
}
