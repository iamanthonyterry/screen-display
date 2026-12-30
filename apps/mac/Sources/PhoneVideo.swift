// Beam phones' cameras: the engine hands over each H.264 picture, VideoToolbox decodes it, and
// it goes back as a live source's frame.

import AppKit
import VideoToolbox

@MainActor
final class PhoneVideo {
    /// By phone, so switching a source to another phone needs no new start.
    private var decoders: [String: H264Decoder] = [:]
    private(set) var latest: [String: CVPixelBuffer] = [:]
    /// The preview tiles on screen, each with the phone it shows.
    private let previews = NSMapTable<NSView, NSString>.weakToStrongObjects()

    func preview(_ view: NSView, of phone: String) {
        previews.setObject(phone as NSString, forKey: view)
        view.layer?.contents = latest[phone].flatMap(surface)
    }

    private func surface(_ buffer: CVPixelBuffer) -> IOSurfaceRef? {
        CVPixelBufferGetIOSurface(buffer)?.takeUnretainedValue()
    }

    /// Forgets phones that aren't sending, so their last picture isn't shown as if it were live.
    func keep(_ phones: Set<String>) {
        decoders = decoders.filter { phones.contains($0.key) }
        latest = latest.filter { phones.contains($0.key) }
        // A tile whose phone stopped sending goes blank rather than holding an old picture.
        for case let view as NSView in previews.keyEnumerator() where !phones.contains(previews.object(forKey: view) as String? ?? "") {
            view.layer?.contents = nil
        }
    }

    /// Call once a frame.
    // shortcut: decodes on the main thread; give it a queue if several phones make the controls stutter.
    func send(to engine: Engine) {
        for sample in engine.phoneVideo() {
            let decoder = decoders[sample.phone] ?? H264Decoder()
            decoders[sample.phone] = decoder
            let show = { (buffer: CVPixelBuffer) in
                self.latest[sample.phone] = buffer
                if !sample.source.isEmpty { engine.videoFrame(source: sample.source, buffer: buffer) }
                let picture = self.surface(buffer)
                for case let view as NSView in self.previews.keyEnumerator() where self.previews.object(forKey: view) as String? == sample.phone {
                    view.layer?.contents = picture
                    // Without this a change made from a timer was never drawn.
                    CATransaction.flush()
                }
            }
            if !decoder.decode([UInt8](sample.data), show: show) {
                engine.phoneKeyframe(phone: sample.phone)
            }
        }
    }
}

extension Engine {
    /// Hands a 32-bit BGRA picture to a source.
    func videoFrame(source: String, buffer: CVPixelBuffer) {
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { return }
        let stride = CVPixelBufferGetBytesPerRow(buffer), height = CVPixelBufferGetHeight(buffer)
        videoFrame(source: source, width: UInt32(CVPixelBufferGetWidth(buffer)), height: UInt32(height), stride: UInt32(stride),
                   data: Data(bytes: base, count: stride * height))
    }
}

/// One stream of Annex B H.264. A new size arrives as new parameter sets, which start it over.
private final class H264Decoder {
    private var sps: [UInt8] = []
    private var pps: [UInt8] = []
    private var format: CMVideoFormatDescription?
    private var session: VTDecompressionSession?

    deinit {
        if let session { VTDecompressionSessionInvalidate(session) }
    }

    /// False when a whole picture is needed before anything more can be shown.
    func decode(_ bytes: [UInt8], show: @escaping (CVPixelBuffer) -> Void) -> Bool {
        var picture: [UInt8] = []
        for unit in units(bytes) {
            switch unit.first.map({ $0 & 0x1f }) {
            case 7:
                if Array(unit) != sps { sps = Array(unit); format = nil }
            case 8:
                if Array(unit) != pps { pps = Array(unit); format = nil }
            default:
                // VideoToolbox wants each unit behind its length, not a start code.
                withUnsafeBytes(of: UInt32(unit.count).bigEndian) { picture.append(contentsOf: $0) }
                picture.append(contentsOf: unit)
            }
        }
        if format == nil, !start() { return false }
        guard let session, let format, !picture.isEmpty else { return true }
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: picture.count, blockAllocator: nil,
                                                 customBlockSource: nil, offsetToData: 0, dataLength: picture.count,
                                                 flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block) == noErr,
              let block, CMBlockBufferReplaceDataBytes(with: picture, blockBuffer: block, offsetIntoDestination: 0,
                                                       dataLength: picture.count) == noErr
        else { return false }
        var sample: CMSampleBuffer?
        var size = picture.count
        guard CMSampleBufferCreateReady(allocator: nil, dataBuffer: block, formatDescription: format, sampleCount: 1,
                                        sampleTimingEntryCount: 0, sampleTimingArray: nil, sampleSizeEntryCount: 1,
                                        sampleSizeArray: &size, sampleBufferOut: &sample) == noErr, let sample
        else { return false }
        var good = false
        // With no flags the handler runs before this returns.
        VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { status, _, image, _, _ in
            if status == noErr, let image {
                good = true
                show(image)
            }
        }
        return good
    }

    private func start() -> Bool {
        if let session { VTDecompressionSessionInvalidate(session) }
        session = nil
        guard !sps.isEmpty, !pps.isEmpty else { return false }
        let made = sps.withUnsafeBufferPointer { sps in
            pps.withUnsafeBufferPointer { pps in
                CMVideoFormatDescriptionCreateFromH264ParameterSets(
                    allocator: nil, parameterSetCount: 2, parameterSetPointers: [sps.baseAddress!, pps.baseAddress!],
                    parameterSetSizes: [sps.count, pps.count], nalUnitHeaderLength: 4, formatDescriptionOut: &format)
            }
        }
        guard made == noErr, let format else { return false }
        // An IOSurface lets the preview tiles show the buffer as it is.
        let out = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                   kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any]()] as [String: Any] as CFDictionary
        return VTDecompressionSessionCreate(allocator: nil, formatDescription: format, decoderSpecification: nil,
                                            imageBufferAttributes: out, outputCallback: nil,
                                            decompressionSessionOut: &session) == noErr
    }

    /// The NAL units between the start codes (00 00 01, with or without another zero before).
    private func units(_ b: [UInt8]) -> [ArraySlice<UInt8>] {
        var starts: [Int] = []
        var i = 0
        while i + 2 < b.count {
            if b[i] == 0, b[i + 1] == 0, b[i + 2] == 1 {
                starts.append(i + 3)
                i += 3
            } else {
                i += 1
            }
        }
        return starts.enumerated().compactMap { n, from in
            var to = n + 1 < starts.count ? starts[n + 1] - 3 : b.count
            while to > from, b[to - 1] == 0 { to -= 1 }
            return to > from ? b[from..<to] : nil
        }
    }
}
