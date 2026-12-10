//! `knowdock healthcheck`: minimaler HTTP-GET auf `/api/health` (für Docker `FROM scratch`).

use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::time::Duration;

/// Zieladresse aus `KNOWDOCK_ADDR`: unspezifizierte IP → Loopback.
fn target(addr: &str) -> Option<SocketAddr> {
    let sa: SocketAddr = addr.parse().ok()?;
    let ip = match sa.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(ip) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        ip => ip,
    };
    Some(SocketAddr::new(ip, sa.port()))
}

fn check(addr: SocketAddr) -> std::io::Result<bool> {
    let timeout = Duration::from_millis(1200);
    let mut s = TcpStream::connect_timeout(&addr, timeout)?;
    s.set_read_timeout(Some(timeout))?;
    s.set_write_timeout(Some(timeout))?;
    s.write_all(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
    let mut buf = [0u8; 64];
    let mut n = 0;
    while n < buf.len() {
        let r = s.read(&mut buf[n..])?;
        if r == 0 {
            break;
        }
        n += r;
        if buf[..n].contains(&b'\n') {
            break;
        }
    }
    let line = String::from_utf8_lossy(&buf[..n]);
    Ok(line.split_whitespace().nth(1) == Some("200"))
}

/// Liefert den Exit-Code (0 = gesund, 1 = nicht gesund).
pub fn run(addr: &str) -> i32 {
    let Some(mut target) = target(addr) else {
        eprintln!("ungültige KNOWDOCK_ADDR: {addr}");
        return 1;
    };
    let mut result = check(target);
    // [::] lauscht evtl. nur auf IPv6 bzw. 0.0.0.0 nur auf IPv4 – zweiten Loopback probieren.
    if !matches!(result, Ok(true)) && target.ip().is_loopback() {
        let alt = if target.is_ipv6() { IpAddr::V4(Ipv4Addr::LOCALHOST) } else { IpAddr::V6(Ipv6Addr::LOCALHOST) };
        if addr.parse::<SocketAddr>().is_ok_and(|a| a.ip().is_unspecified()) {
            target.set_ip(alt);
            result = check(target);
        }
    }
    match result {
        Ok(true) => 0,
        Ok(false) => {
            eprintln!("unhealthy");
            1
        }
        Err(e) => {
            eprintln!("healthcheck fehlgeschlagen: {e}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_mapping() {
        assert_eq!(target("0.0.0.0:8080"), Some("127.0.0.1:8080".parse().unwrap()));
        assert_eq!(target("[::]:9000"), Some("[::1]:9000".parse().unwrap()));
        assert_eq!(target("10.0.0.5:81"), Some("10.0.0.5:81".parse().unwrap()));
        assert_eq!(target("nonsense"), None);
    }
}
