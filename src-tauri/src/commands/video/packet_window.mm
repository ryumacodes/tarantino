#import <AVFoundation/AVFoundation.h>
#include <cerrno>
#include <unistd.h>
#include <vector>

static constexpr NSUInteger maxPacketBytes = 64 * 1024 * 1024;
static constexpr NSUInteger maxSamples = 65536;

static int64_t microseconds(CMTime time) {
    return CMTimeConvertScale(time, 1000000, kCMTimeRoundingMethod_RoundHalfAwayFromZero).value;
}

// Include the held opening picture, B-picture dependencies and the preceding decoder refresh.
static AVSampleCursor *firstDecodeSample(AVAssetTrack *track, CMTime from, CMTime to, CMTime *lastDts) {
    AVSampleCursor *scan = [track makeSampleCursorWithPresentationTimeStamp:from];
    if (!scan || !CMTIME_IS_NUMERIC(scan.decodeTimeStamp)) return nil;
    AVSampleCursor *first = [scan copy];
    *lastDts = scan.decodeTimeStamp;
    NSUInteger steps = 0;
    while (CMTimeCompare(scan.presentationTimeStamp, to) < 0) {
        if (++steps > maxSamples || !CMTIME_IS_NUMERIC(scan.decodeTimeStamp)) return nil;
        *lastDts = CMTimeMaximum(*lastDts, scan.decodeTimeStamp);
        if (CMTimeCompare(scan.decodeTimeStamp, first.decodeTimeStamp) < 0) first = [scan copy];
        if ([scan stepInPresentationOrderByCount:1] != 1) break;
    }
    while (!first.currentSampleSyncInfo.sampleIsFullSync) {
        if (++steps > maxSamples || [first stepInDecodeOrderByCount:-1] != -1) return nil;
    }
    return first;
}

static const char *readGroup(NSMutableDictionary *group, AVAssetTrack *track, NSURL *url,
                             NSFileHandle *file, CMTimeMapping map, CMTime begin, CMTime end,
                             NSMutableData *payload, NSUInteger *sampleCount) {
    // A movie can continue playing audio after its last video edit.
    CMTime videoEnd = CMTimeRangeGetEnd(map.target);
    CMTime cursorStart = begin;
    if (CMTimeCompare(begin, videoEnd) >= 0) {
        cursorStart = CMTimeSubtract(videoEnd, CMTimeMake(1, 720000000));
    }
    CMTime from = CMTimeMapTimeFromRangeToRange(cursorStart, map.target, map.source);
    CMTime to = CMTimeMapTimeFromRangeToRange(CMTimeMinimum(end, videoEnd), map.target, map.source);
    CMTime lastDts;
    AVSampleCursor *cursor = firstDecodeSample(track, from, to, &lastDts);
    if (!cursor) return "Cannot locate a decodable video interval";

    id format = CFBridgingRelease([cursor copyCurrentSampleFormatDescription]);
    if (!format) return "Missing video format";
    CMFormatDescriptionRef fmt = (__bridge CMFormatDescriptionRef)format;
    FourCharCode codec = CMFormatDescriptionGetMediaSubType(fmt);
    NSDictionary *atoms = (__bridge NSDictionary *)CMFormatDescriptionGetExtension(fmt, kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms);
    NSData *config = codec == kCMVideoCodecType_H264 ? atoms[@"avcC"] :
                     codec == kCMVideoCodecType_HEVC ? atoms[@"hvcC"] : nil;
    if (![config isKindOfClass:NSData.class] || !config.length) return "Unsupported video codec configuration";

    CMVideoDimensions dimensions = CMVideoFormatDescriptionGetDimensions(fmt);
    group[@"width"] = @(dimensions.width);
    group[@"height"] = @(dimensions.height);
    // Compressed samples do not carry the movie track's presentation matrix.
    // A standalone texture normalizes its origin to the transformed bounds.
    CGAffineTransform t = track.preferredTransform;
    if (t.a != 1 || t.b != 0 || t.c != 0 || t.d != 1) {
        group[@"displayMatrix"] = @[@(t.a), @(t.b), @(t.c), @(t.d)];
    }
    if (codec == kCMVideoCodecType_H264) {
        CFTypeRef matrix = CMFormatDescriptionGetExtension(fmt, kCMFormatDescriptionExtension_YCbCrMatrix);
        if (matrix && CFEqual(matrix, kCMFormatDescriptionYCbCrMatrix_ITU_R_601_4)) {
            group[@"matrix601"] = @YES;
        }
    }
    if (codec == kCMVideoCodecType_HEVC) {
        NSDictionary *extensions = (__bridge NSDictionary *)CMFormatDescriptionGetExtensions(fmt);
        group[@"rec709"] = @([extensions[(__bridge NSString *)kCMFormatDescriptionExtension_ColorPrimaries]
                              isEqual:(__bridge NSString *)kCMFormatDescriptionColorPrimaries_ITU_R_709_2] &&
                             [extensions[(__bridge NSString *)kCMFormatDescriptionExtension_TransferFunction]
                              isEqual:(__bridge NSString *)kCMFormatDescriptionTransferFunction_ITU_R_709_2] &&
                             [extensions[(__bridge NSString *)kCMFormatDescriptionExtension_YCbCrMatrix]
                              isEqual:(__bridge NSString *)kCMFormatDescriptionYCbCrMatrix_ITU_R_709_2]);
    }
    group[@"codecType"] = @(codec);
    group[@"description"] = [config base64EncodedStringWithOptions:0];
    NSMutableArray *samples = [NSMutableArray array];
    group[@"samples"] = samples;
    std::vector<AVSampleCursorStorageRange> reads;
    NSUInteger payloadEnd = payload.length;
    for (;;) {
        AVSampleCursorStorageRange range = cursor.currentSampleStorageRange;
        if (++(*sampleCount) > maxSamples || range.offset < 0 || range.length <= 0 ||
            range.offset > INT64_MAX - range.length ||
            (uint64_t)range.length > maxPacketBytes - payloadEnd ||
            ![cursor.currentChunkStorageURL.URLByStandardizingPath.path isEqualToString:url.path]) {
            return "Unsupported video packet range";
        }
        id current = CFBridgingRelease([cursor copyCurrentSampleFormatDescription]);
        if (!current || !CMFormatDescriptionEqual(fmt, (__bridge CMFormatDescriptionRef)current)) {
            return "Video format changes inside the decode interval";
        }
        CMTime pts = CMTimeMapTimeFromRangeToRange(cursor.presentationTimeStamp, map.source, map.target);
        CMTime dts = CMTimeMapTimeFromRangeToRange(cursor.decodeTimeStamp, map.source, map.target);
        if (!CMTIME_IS_NUMERIC(pts) || !CMTIME_IS_NUMERIC(dts)) return "Invalid video packet time";
        [samples addObject:@[@(payloadEnd), @(range.length), @(microseconds(pts)),
                             @(microseconds(dts)), @(cursor.currentSampleSyncInfo.sampleIsFullSync)]];
        // Keep decoder order and skip interleaved audio or container data.
        if (!reads.empty() && reads.back().offset + reads.back().length == range.offset) {
            reads.back().length += range.length;
        } else {
            reads.push_back(range);
        }
        payloadEnd += range.length;
        if (CMTimeCompare(cursor.decodeTimeStamp, lastDts) >= 0) break;
        if ([cursor stepInDecodeOrderByCount:1] != 1) return "Missing video packet dependency";
    }
    NSUInteger written = payload.length;
    payload.length = payloadEnd;
    auto *destination = static_cast<uint8_t *>(payload.mutableBytes);
    for (auto range : reads) {
        while (range.length > 0) {
            ssize_t n = pread(file.fileDescriptor, destination + written, range.length, range.offset);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) return "Incomplete video packet";
            written += n;
            range.offset += n;
            range.length -= n;
        }
    }
    return nullptr;
}

extern "C" const char *tarantino_video_packets(const char *path, double fromMs, double toMs, void *context,
    void (*receive)(void *, const void *, size_t, const void *, size_t)) {
    @autoreleasepool {
        NSURL *url = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil].URLByStandardizingPath;
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:@{AVURLAssetPreferPreciseDurationAndTimingKey:@YES}];
        AVAssetTrack *track = [asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
        if (!track) return "Missing video track";
        NSFileHandle *file = [NSFileHandle fileHandleForReadingFromURL:url error:nil];
        if (!file) return "Cannot open video";
        CMTime movieEnd = asset.duration;
        for (AVAssetTrack *audio in [asset tracksWithMediaType:AVMediaTypeAudio]) {
            movieEnd = CMTimeMaximum(movieEnd, CMTimeRangeGetEnd(audio.timeRange));
        }
        CMTime from = CMTimeMakeWithSeconds(fromMs / 1000, 720000000);
        CMTime to = CMTimeMakeWithSeconds(toMs / 1000, 720000000);
        NSMutableArray *groups = [NSMutableArray array];
        NSMutableData *payload = [NSMutableData data];
        NSUInteger sampleCount = 0;
        NSArray<AVAssetTrackSegment *> *segments = track.segments;
        for (AVAssetTrackSegment *segment in segments) {
            CMTimeMapping map = segment.timeMapping;
            CMTime end = CMTimeRangeGetEnd(map.target);
            if (segment == segments.lastObject && !segment.empty) end = CMTimeMaximum(end, movieEnd);
            CMTime begin = CMTimeMaximum(from, map.target.start);
            end = CMTimeMinimum(to, end);
            if (CMTimeCompare(begin, end) >= 0) continue;
            NSMutableDictionary *group = [@{@"start":@(microseconds(begin)), @"end":@(microseconds(end)),
                                             @"empty":@(segment.empty)} mutableCopy];
            [groups addObject:group];
            if (!segment.empty) {
                const char *error = readGroup(group, track, url, file, map, begin, end, payload, &sampleCount);
                if (error) return error;
            }
        }
        if (!groups.count) return "Interval outside movie";
        NSData *header = [NSJSONSerialization dataWithJSONObject:groups options:0 error:nil];
        if (!header.length) return "Cannot serialize video packet metadata";
        receive(context, header.bytes, header.length, payload.bytes, payload.length);
        return nullptr;
    }
}
