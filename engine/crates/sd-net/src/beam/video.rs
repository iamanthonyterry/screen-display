//! One phone's camera: the page offers, we answer, and its H.264 pictures are queued for the app
//! to decode. One WebRTC link and one UDP port per phone.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use str0m::change::SdpOffer;
use str0m::media::{KeyframeRequestKind, Mid};
use str0m::net::{Protocol, Receive};
use str0m::rtp::{Extension, ExtensionMap};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcConfig};
use tokio::net::UdpSocket;
use tokio::sync::Notify;

use super::{Shared, lock};

/// One picture as the phone encoded it (H.264, Annex B).
pub struct Sample {
    pub id: String,
    pub data: Arc<[u8]>,
    pub keyframe: bool,
}

/// A link that has carried nothing for this long is over.
const QUIET: Duration = Duration::from_secs(15);

/// Takes a phone's offer and returns our answer, the link and its socket. `None` for the answer's
/// video when the phone has no H.264.
pub(super) async fn answer(ip: Ipv4Addr, offer: &str) -> Result<(Rtc, UdpSocket, String, bool), String> {
    let offer = SdpOffer::from_sdp_string(offer).map_err(|e| e.to_string())?;
    let socket = UdpSocket::bind(SocketAddr::from((ip, 0))).await.map_err(|e| e.to_string())?;
    // Without the orientation extension the phone turns its own picture upright.
    let mut extensions = ExtensionMap::empty();
    extensions.set(3, Extension::TransportSequenceNumber);
    extensions.set(4, Extension::RtpMid);
    let mut rtc = RtcConfig::new()
        .clear_codecs()
        .enable_h264(true)
        .set_extension_map(extensions)
        .set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()))
        .build(Instant::now());
    let local = socket.local_addr().map_err(|e| e.to_string())?;
    rtc.add_local_candidate(Candidate::host(local, "udp").map_err(|e| e.to_string())?);
    let answer = rtc.sdp_api().accept_offer(offer).map_err(|e| e.to_string())?.to_sdp_string();
    let h264 = answer.contains("H264/90000");
    Ok((rtc, socket, answer, h264))
}

/// Carries one link until the phone goes quiet. `again` asks the phone for a whole picture.
pub(super) async fn run(mut rtc: Rtc, socket: UdpSocket, room: Shared, id: String, again: Arc<Notify>) {
    let Ok(local) = socket.local_addr() else { return };
    let mut buf = vec![0; 2000];
    let mut video: Option<Mid> = None;
    let mut asked = Instant::now() - QUIET;
    let mut heard = Instant::now();
    let mut want = false;
    loop {
        let timeout = loop {
            match rtc.poll_output() {
                Ok(Output::Timeout(t)) => break t,
                Ok(Output::Transmit(t)) => {
                    let _ = socket.send_to(&t.contents, t.destination).await;
                }
                Ok(Output::Event(Event::MediaAdded(m))) => video = Some(m.mid),
                Ok(Output::Event(Event::MediaData(m))) => {
                    heard = Instant::now();
                    want |= !m.contiguous;
                    let keyframe = m.is_keyframe();
                    // A full queue means the app fell behind, and what is left can't be decoded.
                    want |= !lock(&room).queue(Sample { id: id.clone(), data: m.data, keyframe });
                }
                Ok(Output::Event(Event::IceConnectionStateChange(IceConnectionState::Disconnected))) | Err(_) => return,
                Ok(Output::Event(_)) => {}
            }
        };
        // Once a second at most: every whole picture costs the Wi-Fi.
        if want
            && asked.elapsed() > Duration::from_secs(1)
            && let Some(mut writer) = video.and_then(|mid| rtc.writer(mid))
            && writer.request_keyframe(None, KeyframeRequestKind::Pli).is_ok()
        {
            (want, asked) = (false, Instant::now());
            continue;
        }
        if heard.elapsed() > QUIET || !rtc.is_alive() {
            return;
        }
        let input = tokio::select! {
            r = socket.recv_from(&mut buf) => {
                let Ok((n, source)) = r else { continue };
                let Ok(contents) = buf[..n].try_into() else { continue };
                Input::Receive(Instant::now(), Receive { proto: Protocol::Udp, source, destination: local, contents })
            }
            _ = tokio::time::sleep_until(timeout.into()) => Input::Timeout(Instant::now()),
            _ = again.notified() => {
                want = true;
                Input::Timeout(Instant::now())
            }
        };
        if rtc.handle_input(input).is_err() {
            return;
        }
    }
}
