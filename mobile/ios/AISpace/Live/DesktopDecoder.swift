import AVFoundation
import CoreMedia
import ImageIO
import QuartzCore
import VideoToolbox

/// Decodes and draws a desktop session's frames (docs/desktop.md#the-viewer, natively):
///
/// - Video: the access unit's SPS and PPS make a `CMVideoFormatDescription`, the slices go to a
///   `VTDecompressionSession` as an AVCC sample, and each decoded picture is handed to an
///   `AVSampleBufferDisplayLayer` to show at once (`DisplayImmediately`), never queued. The frame
///   is acknowledged when VideoToolbox has given its picture back, which is what paces the host.
/// - Pictures: JPEG through ImageIO, decoded off the main thread, as the contents of a plain layer.
///
/// Work runs on one serial queue, so results come back in the order the frames came. The layers
/// belong to the decoder, not to a view, so the last picture stays while a session is opened again.
@MainActor
final class DesktopDecoder: DesktopFrameSink {
    let videoLayer = AVSampleBufferDisplayLayer()
    let pictureLayer = CALayer()
    /// The picture's size in pixels changed (a new source, another mode).
    var onSize: (CGSize) -> Void = { _ in }
    private(set) var size: CGSize = .zero
    private let worker = Worker()

    init() {
        videoLayer.videoGravity = .resize
        pictureLayer.contentsGravity = .resize
        pictureLayer.magnificationFilter = .linear
        videoLayer.isHidden = true
        pictureLayer.isHidden = true
    }

    func video(_ unit: H264AccessUnit, newFormat: Bool, done: @escaping @MainActor (DesktopDecodeResult) -> Void) {
        worker.queue.async { [weak self, worker] in
            let out = worker.decode(unit, newFormat: newFormat)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self else { return done(.failed) }
                    guard let sample = out else { return done(.failed) }
                    let renderer = self.videoLayer.sampleBufferRenderer
                    if renderer.status == .failed { renderer.flush() }
                    renderer.enqueue(sample.buffer)
                    self.show(video: true, width: sample.width, height: sample.height)
                    done(.drawn(width: sample.width, height: sample.height))
                }
            }
        }
    }

    func picture(_ jpeg: Data, done: @escaping @MainActor (DesktopDecodeResult) -> Void) {
        worker.queue.async { [weak self] in
            let options = [kCGImageSourceShouldCacheImmediately: true] as CFDictionary
            let image = CGImageSourceCreateWithData(jpeg as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, options) }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, let image else { return done(.failed) }
                    CATransaction.begin()
                    CATransaction.setDisableActions(true)
                    self.pictureLayer.contents = image
                    CATransaction.commit()
                    self.show(video: false, width: image.width, height: image.height)
                    done(.drawn(width: image.width, height: image.height))
                }
            }
        }
    }

    func resetDecoder() {
        worker.queue.async { [worker] in worker.invalidate() }
    }

    func clear() {
        resetDecoder()
        videoLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
        pictureLayer.contents = nil
        videoLayer.isHidden = true
        pictureLayer.isHidden = true
        size = .zero
    }

    private func show(video: Bool, width: Int, height: Int) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        videoLayer.isHidden = !video
        pictureLayer.isHidden = video
        if video { pictureLayer.contents = nil }
        CATransaction.commit()
        let next = CGSize(width: width, height: height)
        if next != size {
            size = next
            onSize(next)
        }
    }

    /// A decoded picture ready for the display layer.
    struct Decoded: @unchecked Sendable {
        let buffer: CMSampleBuffer
        let width: Int
        let height: Int
    }

    /// VideoToolbox's side, used on its queue only.
    private final class Worker: @unchecked Sendable {
        let queue = DispatchQueue(label: "dev.ai-space.desktop.decode", qos: .userInteractive)
        private var format: CMVideoFormatDescription?
        private var session: VTDecompressionSession?

        func invalidate() {
            if let session { VTDecompressionSessionInvalidate(session) }
            session = nil
            format = nil
        }

        func decode(_ unit: H264AccessUnit, newFormat: Bool) -> Decoded? {
            if newFormat || session == nil, let sps = unit.sps, let pps = unit.pps {
                invalidate()
                guard let f = Self.format(sps: sps, pps: pps), let s = Self.session(f) else { return nil }
                format = f
                session = s
            }
            guard let session, let format, !unit.avcc.isEmpty, let sample = Self.sample(unit.avcc, format: format) else { return nil }
            let out = Output()
            // Synchronous: the output handler runs before this returns, so its picture is this frame's.
            let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { status, _, image, _, _ in
                if status != noErr { out.failed = true }
                out.image = image
            }
            guard status == noErr, !out.failed, let picture = out.image else { return nil }
            guard let shown = Self.displayable(picture) else { return nil }
            return Decoded(buffer: shown, width: CVPixelBufferGetWidth(picture), height: CVPixelBufferGetHeight(picture))
        }

        /// What the output handler gave back.
        private final class Output: @unchecked Sendable {
            var image: CVImageBuffer?
            var failed = false
        }

        private static func format(sps: Data, pps: Data) -> CMVideoFormatDescription? {
            var f: CMVideoFormatDescription?
            let status = sps.withUnsafeBytes { s in
                pps.withUnsafeBytes { p -> OSStatus in
                    let pointers = [s.bindMemory(to: UInt8.self).baseAddress!, p.bindMemory(to: UInt8.self).baseAddress!]
                    let sizes = [sps.count, pps.count]
                    return CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: kCFAllocatorDefault, parameterSetCount: 2,
                                                                               parameterSetPointers: pointers, parameterSetSizes: sizes,
                                                                               nalUnitHeaderLength: 4, formatDescriptionOut: &f)
                }
            }
            return status == noErr ? f : nil
        }

        private static func session(_ format: CMVideoFormatDescription) -> VTDecompressionSession? {
            let attributes: [CFString: Any] = [
                kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
            ]
            var s: VTDecompressionSession?
            let status = VTDecompressionSessionCreate(allocator: kCFAllocatorDefault, formatDescription: format, decoderSpecification: nil,
                                                      imageBufferAttributes: attributes as CFDictionary, outputCallback: nil, decompressionSessionOut: &s)
            guard status == noErr, let s else { return nil }
            VTSessionSetProperty(s, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
            return s
        }

        private static func sample(_ avcc: Data, format: CMVideoFormatDescription) -> CMSampleBuffer? {
            var block: CMBlockBuffer?
            guard CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: avcc.count, blockAllocator: kCFAllocatorDefault,
                                                     customBlockSource: nil, offsetToData: 0, dataLength: avcc.count, flags: 0, blockBufferOut: &block) == noErr,
                  let block else { return nil }
            let copied = avcc.withUnsafeBytes { CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: avcc.count) }
            guard copied == noErr else { return nil }
            var sample: CMSampleBuffer?
            var size = avcc.count
            guard CMSampleBufferCreateReady(allocator: kCFAllocatorDefault, dataBuffer: block, formatDescription: format, sampleCount: 1,
                                            sampleTimingEntryCount: 0, sampleTimingArray: nil, sampleSizeEntryCount: 1, sampleSizeArray: &size,
                                            sampleBufferOut: &sample) == noErr else { return nil }
            return sample
        }

        /// A decoded picture as a sample the display layer shows as soon as it gets it.
        private static func displayable(_ image: CVImageBuffer) -> CMSampleBuffer? {
            var format: CMVideoFormatDescription?
            guard CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: image, formatDescriptionOut: &format) == noErr,
                  let format else { return nil }
            var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: .zero, decodeTimeStamp: .invalid)
            var sample: CMSampleBuffer?
            guard CMSampleBufferCreateReadyWithImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: image, formatDescription: format,
                                                           sampleTiming: &timing, sampleBufferOut: &sample) == noErr, let sample else { return nil }
            if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true), CFArrayGetCount(attachments) > 0 {
                let dict = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
                CFDictionarySetValue(dict, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                                     Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
            }
            return sample
        }
    }
}
