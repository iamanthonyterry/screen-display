import AVFoundation
import CoreAudio

/// Plays the videos of the scene on screen: AVFoundation decodes and sends the sound, and each
/// new picture goes to the engine as a live source's frame.
@MainActor
final class VideoPlayers {
    private struct Playing {
        let player: AVPlayer
        let output: AVPlayerItemVideoOutput
        let ended: NSObjectProtocol
    }

    private let folder: URL
    private var playing: [String: Playing] = [:]

    init(folder: URL) { self.folder = folder }

    /// Starts what came on screen from the top and stops what left it. `wanted` is source id to file.
    func show(_ wanted: [String: String], sound: String) {
        for (id, old) in playing where wanted[id] == nil {
            old.player.pause()
            NotificationCenter.default.removeObserver(old.ended)
            playing[id] = nil
        }
        for (id, file) in wanted where playing[id] == nil {
            let item = AVPlayerItem(url: folder.appendingPathComponent(file))
            // shortcut: frames are copied at the video's own size; ask for 1920 wide if 4K files stutter.
            let output = AVPlayerItemVideoOutput(pixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
            item.add(output)
            let player = AVPlayer(playerItem: item)
            // It repeats until the scene changes.
            let ended = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak player] _ in
                MainActor.assumeIsolated {
                    player?.seek(to: .zero)
                    player?.play()
                }
            }
            playing[id] = Playing(player: player, output: output, ended: ended)
            setSound(sound)
            player.play()
        }
    }

    /// Empty is the Mac's own choice of output.
    func setSound(_ device: String) {
        for p in playing.values { p.player.audioOutputDeviceUniqueID = device.isEmpty ? nil : device }
    }

    func playOrPause(_ id: String) {
        guard let player = playing[id]?.player else { return }
        if player.rate == 0 { player.play() } else { player.pause() }
    }

    func restart(_ id: String) {
        playing[id]?.player.seek(to: .zero)
        playing[id]?.player.play()
    }

    /// Call once a frame.
    func send(to engine: Engine) {
        for (id, p) in playing {
            let time = p.output.itemTime(forHostTime: CACurrentMediaTime())
            guard p.output.hasNewPixelBuffer(forItemTime: time), let buffer = p.output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil)
            else { continue }
            CVPixelBufferLockBaseAddress(buffer, .readOnly)
            defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
            guard let base = CVPixelBufferGetBaseAddress(buffer) else { continue }
            let stride = CVPixelBufferGetBytesPerRow(buffer), height = CVPixelBufferGetHeight(buffer)
            engine.videoFrame(source: id, width: UInt32(CVPixelBufferGetWidth(buffer)), height: UInt32(height), stride: UInt32(stride),
                              data: Data(bytes: base, count: stride * height))
        }
    }

    /// The Mac's sound outputs, as (the id AVPlayer takes, name).
    static func soundOutputs() -> [(id: String, name: String)] {
        func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal)
            -> AudioObjectPropertyAddress {
            AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
        }
        func text(_ device: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> String? {
            var at = address(selector), value: Unmanaged<CFString>?, size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
            guard AudioObjectGetPropertyData(device, &at, 0, nil, &size, &value) == noErr else { return nil }
            return value?.takeRetainedValue() as String?
        }
        let system = AudioObjectID(kAudioObjectSystemObject)
        var at = address(kAudioHardwarePropertyDevices), size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &at, 0, nil, &size) == noErr else { return [] }
        var devices = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(system, &at, 0, nil, &size, &devices) == noErr else { return [] }
        return devices.compactMap { device in
            var streams = address(kAudioDevicePropertyStreams, kAudioDevicePropertyScopeOutput), bytes: UInt32 = 0
            guard AudioObjectGetPropertyDataSize(device, &streams, 0, nil, &bytes) == noErr, bytes > 0,
                  let id = text(device, kAudioDevicePropertyDeviceUID), let name = text(device, kAudioObjectPropertyName)
            else { return nil }
            return (id, name)
        }
    }
}
