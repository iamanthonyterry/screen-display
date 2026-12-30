//! Beam's switch: whether phones can join, at which address, and the certificate that lets their
//! browsers trust this computer.

use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use sd_net::beam::{BeamConfig, BeamServer, CA_NAME, Look, Phone};
use tokio::runtime::Runtime;

/// 1.x's ports: the setup page sends phones to 8443.
const HTTP_PORT: u16 = 8080;
const HTTPS_PORT: u16 = 8443;

#[derive(Default)]
pub struct Status {
    pub on: bool,
    /// What the join code says: the setup page, which hands over to HTTPS.
    pub url: String,
    pub error: String,
    pub phones: Vec<Phone>,
    pub look: Look,
}

#[derive(Default)]
struct Live {
    /// The host asked for phones to be let in.
    wanted: bool,
    server: Option<BeamServer>,
    ip: Option<Ipv4Addr>,
    error: String,
    look: Look,
}

pub(crate) struct Beam {
    dir: PathBuf,
    runtime: Runtime,
    live: Mutex<Live>,
}

fn lan_ip() -> Option<Ipv4Addr> {
    let mut all = if_addrs::get_if_addrs().unwrap_or_default();
    // en0 is the built-in network on a Mac.
    all.sort_by_key(|i| (i.name != "en0", i.name.clone()));
    all.into_iter().filter(|i| !i.is_loopback() && !i.is_link_local()).find_map(|i| match i.ip() {
        std::net::IpAddr::V4(ip) if ip.is_private() => Some(ip),
        _ => None,
    })
}

fn has(ip: Ipv4Addr) -> bool {
    if_addrs::get_if_addrs().unwrap_or_default().iter().any(|i| i.ip() == ip)
}

fn openssl(dir: &Path, args: &[&str]) -> Result<(), String> {
    let program = if cfg!(target_os = "macos") { "/usr/bin/openssl" } else { "openssl" };
    let out = std::process::Command::new(program).args(args).current_dir(dir).output().map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(());
    }
    Err(String::from_utf8_lossy(&out.stderr).lines().last().unwrap_or("openssl failed").into())
}

/// Makes the certificates 1.x's `make-cert.sh` makes, in `dir`: an authority once, which phones
/// install, and a server certificate again whenever the address changes or it nears its end.
/// Returns (server certificate, its key, authority).
fn certificates(dir: &Path, ip: Ipv4Addr) -> Result<(String, String, String), String> {
    let io = |e: std::io::Error| e.to_string();
    std::fs::create_dir_all(dir).map_err(io)?;
    // Only this user may read the keys, from the moment they are written.
    #[cfg(unix)]
    std::fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).map_err(io)?;
    let write = |name: &str, text: String| std::fs::write(dir.join(name), text).map_err(io);
    if !dir.join("ca.crt").exists() || !dir.join("ca.key").exists() {
        write(
            "ca.cnf",
            format!(
                "[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n[dn]\nCN={CA_NAME}\n\
             [v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n"
            ),
        )?;
        openssl(
            dir,
            &[
                "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "3650", "-keyout", "ca.key", "-out", "ca.crt",
                "-config", "ca.cnf",
            ],
        )?;
        let _ = std::fs::remove_file(dir.join("server.ip"));
    }
    let fresh = std::fs::metadata(dir.join("server.ip"))
        .and_then(|m| m.modified())
        .is_ok_and(|t| t.elapsed().is_ok_and(|age| age.as_secs() < 300 * 86400));
    if !fresh || std::fs::read_to_string(dir.join("server.ip")).ok() != Some(ip.to_string()) {
        write("server.cnf", format!("[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN={ip}\n"))?;
        write(
            "server.ext",
            format!(
                "[v3]\nauthorityKeyIdentifier=keyid\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n\
                 extendedKeyUsage=serverAuth\nsubjectAltName=IP:{ip},IP:127.0.0.1,DNS:localhost\n"
            ),
        )?;
        openssl(
            dir,
            &[
                "req",
                "-new",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-sha256",
                "-keyout",
                "server.key",
                "-out",
                "server.csr",
                "-config",
                "server.cnf",
            ],
        )?;
        // 397 days: Apple accepts no more than this for a server certificate.
        openssl(
            dir,
            &[
                "x509",
                "-req",
                "-in",
                "server.csr",
                "-CA",
                "ca.crt",
                "-CAkey",
                "ca.key",
                "-CAcreateserial",
                "-out",
                "server.crt",
                "-days",
                "397",
                "-sha256",
                "-extfile",
                "server.ext",
                "-extensions",
                "v3",
            ],
        )?;
        write("server.ip", ip.to_string())?;
    }
    #[cfg(unix)]
    for key in ["ca.key", "server.key"] {
        std::fs::set_permissions(dir.join(key), std::os::unix::fs::PermissionsExt::from_mode(0o600)).map_err(io)?;
    }
    let read = |name: &str| std::fs::read_to_string(dir.join(name)).map_err(io);
    Ok((read("server.crt")?, read("server.key")?, read("ca.crt")?))
}

impl Beam {
    pub(crate) fn new(dir: &Path) -> Result<Self, String> {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().map_err(|e| e.to_string())?;
        Ok(Beam { dir: dir.join("beam"), runtime, live: Mutex::default() })
    }

    fn live(&self) -> MutexGuard<'_, Live> {
        self.live.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Starts or stops letting phones in, and returns the address for the join code.
    pub(crate) fn set_on(&self, on: bool) -> String {
        let mut live = self.live();
        if let Some(server) = live.server.take() {
            self.runtime.block_on(server.stop());
        }
        live.ip = None;
        live.wanted = on;
        live.error.clear();
        if !on {
            return String::new();
        }
        let Some(ip) = lan_ip() else {
            live.error = "This computer is not on a network phones could reach.".into();
            return String::new();
        };
        let started = certificates(&self.dir, ip).and_then(|(cert, key, ca)| {
            let cfg = BeamConfig { ip, http_port: HTTP_PORT, https_port: HTTPS_PORT, cert, key, ca };
            self.runtime.block_on(BeamServer::start(cfg)).map_err(|e| match e.kind() {
                std::io::ErrorKind::AddrInUse => format!("Beam's {e}. Is Screen Display 1.x running?"),
                _ => e.to_string(),
            })
        });
        match started {
            Ok(server) => {
                server.set_look(live.look.clone());
                live.ip = Some(ip);
                live.server = Some(server);
                url(ip)
            }
            Err(e) => {
                live.error = e;
                String::new()
            }
        }
    }

    /// True once the address phones use is gone and there is another to use. A second network
    /// coming up is not a move: restarting would drop every phone. Also true when a restart
    /// failed, so it is tried again.
    pub(crate) fn moved(&self) -> bool {
        let live = self.live();
        match live.ip {
            Some(ip) => live.wanted && !has(ip) && lan_ip().is_some(),
            None => live.wanted && lan_ip().is_some(),
        }
    }

    pub(crate) fn status(&self) -> Status {
        let live = self.live();
        Status {
            on: live.server.is_some(),
            url: live.ip.map(url).unwrap_or_default(),
            error: live.error.clone(),
            phones: live.server.as_ref().map(BeamServer::phones).unwrap_or_default(),
            look: live.look.clone(),
        }
    }

    pub(crate) fn set_look(&self, look: Look) {
        let mut live = self.live();
        if let Some(server) = &live.server {
            server.set_look(look);
            live.look = server.look();
        } else {
            live.look = look;
        }
    }

    pub(crate) fn with(&self, f: impl FnOnce(&BeamServer)) {
        if let Some(server) = &self.live().server {
            f(server);
        }
    }
}

fn url(ip: Ipv4Addr) -> String {
    format!("http://{ip}:{HTTP_PORT}/join")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_certificate_follows_the_address_and_the_authority_stays() {
        let dir = std::env::temp_dir().join(format!("sd-beam-cert-{}", std::process::id()));
        let (cert, key, ca) = certificates(&dir, Ipv4Addr::new(192, 168, 1, 2)).unwrap();
        assert!(key.contains("PRIVATE KEY"));
        assert_eq!(certificates(&dir, Ipv4Addr::new(192, 168, 1, 2)).unwrap().0, cert);
        let (moved, _, same) = certificates(&dir, Ipv4Addr::new(10, 0, 0, 5)).unwrap();
        assert_ne!(moved, cert);
        assert_eq!(same, ca);
        let _ = std::fs::remove_dir_all(dir);
    }
}
