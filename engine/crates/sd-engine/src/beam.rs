//! Beam's switch: whether phones can join, at which address, and the certificate that lets their
//! browsers trust this computer.

use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use sd_net::beam::{BeamConfig, BeamServer, CA_NAME, Look, Phone, QuizScreen, check_certificate};
use tokio::runtime::Runtime;

/// 1.x's ports: the setup page sends phones to 8443.
const HTTP_PORT: u16 = 8080;
const HTTPS_PORT: u16 = 8443;
/// The public authorities macOS trusts. Not the keychain: what only this Mac trusts, a phone won't.
const PUBLIC_ROOTS: &str = "/etc/ssl/cert.pem";

#[derive(Default)]
pub struct Status {
    pub on: bool,
    /// What the join code says: the named HTTPS address, or without one the setup page, which
    /// hands over to HTTPS.
    pub url: String,
    /// The organization's own name, empty when phones use the self-made certificate.
    pub domain: String,
    /// When that certificate runs out, as openssl writes it.
    pub expires: String,
    /// This computer's address, which the name has to point at.
    pub address: String,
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
    url: String,
    domain: String,
    expires: String,
}

pub(crate) struct Beam {
    /// The quiz as the screen shows it; the engine's thread reads it each frame.
    pub(crate) screen: QuizScreen,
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

/// A bare public name such as beam.example.org, as 1.x accepts it.
fn domain_name(text: &str) -> Result<String, String> {
    let name = text.trim().trim_end_matches('.').to_ascii_lowercase();
    let label = |l: &str| {
        !l.is_empty()
            && l.len() <= 63
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    let labels: Vec<&str> = name.split('.').collect();
    let numeric = labels.last().is_some_and(|l| l.bytes().all(|b| b.is_ascii_digit()));
    if name.len() > 253
        || labels.len() < 2
        || !labels.iter().all(|l| label(l))
        || numeric
        || name.ends_with(".local")
        || name.ends_with(".localhost")
    {
        return Err("Use only a public domain name, such as beam.example.org.".into());
    }
    Ok(name)
}

/// The organization's certificate, as saved: (name, chain, key).
fn saved_domain(dir: &Path) -> Result<Option<(String, String, String)>, String> {
    let folder = dir.join("domain");
    if !folder.exists() {
        return Ok(None);
    }
    let read =
        |name: &str| std::fs::read_to_string(folder.join(name)).map_err(|e| format!("Your domain's certificate cannot be read: {e}"));
    Ok(Some((read("name")?, read("cert")?, read("key")?)))
}

/// Writes all three together: a save that fails leaves the set that was there.
fn save_domain(dir: &Path, name: &str, cert: &str, key: &str) -> Result<(), String> {
    let io = |e: std::io::Error| e.to_string();
    std::fs::create_dir_all(dir).map_err(io)?;
    #[cfg(unix)]
    std::fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).map_err(io)?;
    let (folder, new, old) = (dir.join("domain"), dir.join("domain.new"), dir.join("domain.old"));
    let _ = std::fs::remove_dir_all(&new);
    let _ = std::fs::remove_dir_all(&old);
    std::fs::create_dir(&new).map_err(io)?;
    for (file, text) in [("name", name), ("cert", cert), ("key", key)] {
        let path = new.join(file);
        std::fs::write(&path, text).map_err(io)?;
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600)).map_err(io)?;
    }
    if folder.exists() {
        std::fs::rename(&folder, &old).map_err(io)?;
    }
    if let Err(e) = std::fs::rename(&new, &folder) {
        let _ = std::fs::rename(&old, &folder);
        return Err(io(e));
    }
    let _ = std::fs::remove_dir_all(old);
    Ok(())
}

fn expiry(dir: &Path) -> String {
    let program = if cfg!(target_os = "macos") { "/usr/bin/openssl" } else { "openssl" };
    std::process::Command::new(program)
        .args(["x509", "-enddate", "-noout", "-in"])
        .arg(dir.join("domain/cert"))
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().strip_prefix("notAfter=").map(str::to_string))
        .unwrap_or_default()
}

impl Beam {
    pub(crate) fn new(dir: &Path) -> Result<Self, String> {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().map_err(|e| e.to_string())?;
        let dir = dir.join("beam");
        let domain = saved_domain(&dir).ok().flatten().map(|d| d.0).unwrap_or_default();
        let expires = if domain.is_empty() { String::new() } else { expiry(&dir) };
        Ok(Beam { screen: Default::default(), dir, runtime, live: Mutex::new(Live { domain, expires, ..Live::default() }) })
    }

    fn live(&self) -> MutexGuard<'_, Live> {
        self.live.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Takes the organization's certificate, after checking that phones would accept it. The
    /// files are copied, so a renewed certificate has to be chosen again.
    pub(crate) fn set_domain(&self, domain: &str, cert: &Path, key: &Path) -> Result<(), String> {
        let domain = domain_name(domain)?;
        let read = |path: &Path| std::fs::read_to_string(path).map_err(|e| format!("That file cannot be read: {e}"));
        let (cert, key) = (read(cert)?, read(key)?);
        check_certificate(&cert, &key, &domain, &read(Path::new(PUBLIC_ROOTS))?)?;
        let mut live = self.live();
        save_domain(&self.dir, &domain, &cert, &key)?;
        live.domain = domain;
        live.expires = expiry(&self.dir);
        Ok(())
    }

    /// Goes back to the self-made certificate.
    pub(crate) fn clear_domain(&self) -> Result<(), String> {
        let mut live = self.live();
        match std::fs::remove_dir_all(self.dir.join("domain")) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
        live.domain.clear();
        live.expires.clear();
        Ok(())
    }

    /// Whether the host has asked for phones to be let in, started or not.
    pub(crate) fn wanted(&self) -> bool {
        self.live().wanted
    }

    /// Starts or stops letting phones in, and returns the address for the join code.
    pub(crate) fn set_on(&self, on: bool) -> String {
        let mut live = self.live();
        if let Some(server) = live.server.take() {
            self.runtime.block_on(server.stop());
        }
        // shortcut: a quiz ends when Beam stops or restarts; keep the game here if a network move mid-quiz ever matters.
        *self.screen.lock().unwrap_or_else(|e| e.into_inner()) = Default::default();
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
        // A saved domain that no longer works stops the start: falling back to the self-made
        // certificate would hand out a join code the operator does not expect.
        let started = saved_domain(&self.dir).and_then(|own| {
            let (cert, key, ca, domain) = match own {
                Some((domain, cert, key)) => {
                    let roots = std::fs::read_to_string(PUBLIC_ROOTS).map_err(|e| e.to_string())?;
                    // shortcut: checked when Beam starts, not while it runs; watch the date if a show could outlast a certificate.
                    check_certificate(&cert, &key, &domain, &roots)?;
                    (cert, key, String::new(), Some(domain))
                }
                None => {
                    let (cert, key, ca) = certificates(&self.dir, ip)?;
                    (cert, key, ca, None)
                }
            };
            let url = match &domain {
                Some(domain) => format!("https://{domain}:{HTTPS_PORT}/join"),
                None => url(ip),
            };
            let cfg = BeamConfig { ip, http_port: HTTP_PORT, https_port: HTTPS_PORT, cert, key, ca, domain, quiz: self.screen.clone() };
            let server = self.runtime.block_on(BeamServer::start(cfg)).map_err(|e| match e.kind() {
                std::io::ErrorKind::AddrInUse => format!("Beam's {e}. Is another copy of Screen Display running?"),
                _ => e.to_string(),
            })?;
            Ok((server, url))
        });
        match started {
            Ok((server, url)) => {
                server.set_look(live.look.clone());
                live.ip = Some(ip);
                live.server = Some(server);
                live.url = url.clone();
                url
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
            url: if live.ip.is_some() { live.url.clone() } else { String::new() },
            domain: live.domain.clone(),
            expires: live.expires.clone(),
            address: lan_ip().map(|ip| ip.to_string()).unwrap_or_default(),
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

    pub(crate) fn running(&self) -> bool {
        self.live().server.is_some()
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
    fn a_certificate_must_suit_the_name_the_key_and_the_public_roots() {
        let temp = |name: &str| std::env::temp_dir().join(format!("sd-beam-{name}-{}", std::process::id()));
        let (dir, other) = (temp("own"), temp("other"));
        let ip = Ipv4Addr::new(192, 168, 1, 2);
        let (cert, key, ca) = certificates(&dir, ip).unwrap();
        let (_, other_key, _) = certificates(&other, ip).unwrap();
        assert_eq!(check_certificate(&cert, &key, "localhost", &ca), Ok(()));
        assert!(check_certificate(&cert, &key, "beam.example.org", &ca).unwrap_err().contains("is not for"));
        assert!(check_certificate(&cert, &other_key, "localhost", &ca).unwrap_err().contains("private key"));
        assert!(check_certificate("junk", &key, "localhost", &ca).unwrap_err().contains("PEM"));
        // The self-made certificate is not one a phone would take. Only macOS keeps its roots there.
        #[cfg(target_os = "macos")]
        {
            let public = std::fs::read_to_string(PUBLIC_ROOTS).unwrap();
            assert!(check_certificate(&cert, &key, "localhost", &public).unwrap_err().contains("would not trust"));
        }

        save_domain(&dir, "beam.example.org", &cert, &key).unwrap();
        certificates(&dir, Ipv4Addr::new(10, 0, 0, 5)).unwrap();
        assert_eq!(saved_domain(&dir).unwrap(), Some(("beam.example.org".into(), cert.clone(), key.clone())));
        // A refused save leaves the set that was there.
        let beam = Beam::new(dir.parent().unwrap()).unwrap();
        let beam = Beam { dir: dir.clone(), ..beam };
        assert!(beam.set_domain("beam.example.org", &dir.join("server.crt"), &dir.join("server.key")).is_err());
        assert_eq!(saved_domain(&dir).unwrap().unwrap().1, cert);
        beam.clear_domain().unwrap();
        assert_eq!(saved_domain(&dir).unwrap(), None);
        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(other);
    }

    #[test]
    fn only_a_public_name_is_a_domain() {
        assert_eq!(domain_name(" Beam.Example.org. ").as_deref(), Ok("beam.example.org"));
        for bad in ["", "localhost", "a.local", "192.168.1.2", "https://a.org", "a.org:8443", "-a.org", "a b.org"] {
            assert!(domain_name(bad).is_err(), "{bad}");
        }
    }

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
