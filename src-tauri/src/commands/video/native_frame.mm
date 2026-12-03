#import <AVFoundation/AVFoundation.h>
#import <ImageIO/ImageIO.h>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>

// AVAsset.duration can be shorter than the AAC track even when its
// presented time range extends to the movie endpoint used by the editor.
static CMTime moviePresentationEnd(AVAsset *asset) {
    CMTime end = asset.duration;
    for (AVAssetTrack *audio in [asset tracksWithMediaType:AVMediaTypeAudio]) {
        CMTime audioEnd = CMTimeRangeGetEnd(audio.timeRange);
        if (CMTIME_IS_NUMERIC(audioEnd) && (!CMTIME_IS_NUMERIC(end) || CMTimeCompare(audioEnd, end) > 0)) {
            end = audioEnd;
        }
    }
    return end;
}

static CMTime firstVideoTimeAfterEmptyEdit(AVAssetTrack *track) {
    NSArray<AVAssetTrackSegment *> *segments = track.segments;
    if (!segments.firstObject.isEmpty) return kCMTimeInvalid;
    for (AVAssetTrackSegment *segment in segments) {
        if (!segment.isEmpty) return segment.timeMapping.target.start;
    }
    return kCMTimeInvalid;
}

// Match the generator's oriented, width-limited raster for an interval during
// which the movie presents no video sample.
static CGImageRef copyEmptyOpeningFrame(AVAssetTrack *track, CMTime requested, unsigned int width) {
    CMTime start = firstVideoTimeAfterEmptyEdit(track);
    if (!CMTIME_IS_NUMERIC(start) || CMTimeCompare(requested, start) >= 0) return nullptr;
    CGRect bounds = CGRectApplyAffineTransform((CGRect){CGPointZero, track.naturalSize}, track.preferredTransform);
    double w = CGRectGetWidth(bounds), h = CGRectGetHeight(bounds);
    if (!std::isfinite(w) || !std::isfinite(h) || w <= 0 || h <= 0) return nullptr;
    size_t rasterWidth = static_cast<size_t>(std::max(1.0, std::min(w, static_cast<double>(width))));
    size_t rasterHeight = static_cast<size_t>(std::max(1.0, h * rasterWidth / w));
    CGColorSpaceRef gray = CGColorSpaceCreateDeviceGray();
    CGContextRef context = CGBitmapContextCreate(nullptr, rasterWidth, rasterHeight, 8, 0, gray, kCGImageAlphaNone);
    CGColorSpaceRelease(gray);
    if (!context) return nullptr;
    CGContextSetGrayFillColor(context, 0, 1);
    CGContextFillRect(context, CGRectMake(0, 0, rasterWidth, rasterHeight));
    CGImageRef image = CGBitmapContextCreateImage(context);
    CGContextRelease(context);
    return image;
}

// Sample cursors use media time. Map their presentation timestamps through
// the movie edits so the browser can look up a displayed picture's interval.
extern "C" void tarantino_picture_boundaries(const char *path, double fromMs, double toMs,
    void *context, void (*append)(void *, double)) {
    @autoreleasepool {
        NSURL *url = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil];
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:@{AVURLAssetPreferPreciseDurationAndTimingKey:@YES}];
        AVAssetTrack *track = [asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
        NSArray<AVAssetTrackSegment *> *segments = track.segments;
        for (AVAssetTrackSegment *segment in segments) {
            CMTimeMapping m = segment.timeMapping;
            double start = CMTimeGetSeconds(m.target.start) * 1000;
            double end = CMTimeGetSeconds(CMTimeRangeGetEnd(m.target)) * 1000;
            if (!std::isfinite(end) || !(end > start)) continue;
            // Preview and export hold the last picture while the audio track continues.
            double displayEnd = end;
            if (segment == segments.lastObject && !segment.empty) {
                displayEnd = std::max(end, CMTimeGetSeconds(moviePresentationEnd(asset)) * 1000);
            }
            if (displayEnd <= fromMs) continue;
            if (end <= fromMs) {
                append(context, displayEnd);
                return;
            }
            if (start >= fromMs) append(context, start);
            if (start > toMs) return;
            // Include the next boundary even when it lies beyond this page.
            if (segment.empty) {
                append(context, end);
                if (end > toMs) return;
                continue;
            }
            double mediaStart = CMTimeGetSeconds(m.source.start);
            double rate = CMTimeGetSeconds(m.source.duration) / CMTimeGetSeconds(m.target.duration);
            if (!std::isfinite(mediaStart) || !std::isfinite(rate) || rate <= 0) continue;
            double at = mediaStart + std::max(0.0, fromMs - start) * rate / 1000;
            AVSampleCursor *cursor = [track makeSampleCursorWithPresentationTimeStamp:CMTimeMakeWithSeconds(at, 720000000)];
            if (!cursor) continue;
            do {
                double pts = CMTimeGetSeconds(cursor.presentationTimeStamp);
                double time = start + (pts - mediaStart) * 1000 / rate;
                if (!std::isfinite(time) || time >= end) break;
                if (time > start && time >= fromMs) append(context, time);
                if (time > toMs) return;
            } while ([cursor stepInPresentationOrderByCount:1] == 1);
            append(context, displayEnd);
            if (displayEnd > toMs) return;
        }
    }
}

// Return the media clock of each edit only for tracks that rescale samples.
extern "C" void tarantino_video_rate_edits(const char *path, void *context,
    void (*append)(void *, double, double, double, double)) {
    @autoreleasepool {
        NSURL *url = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil];
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:@{
            AVURLAssetPreferPreciseDurationAndTimingKey: @YES }];
        NSArray<AVAssetTrackSegment *> *segments = [asset tracksWithMediaType:AVMediaTypeVideo].firstObject.segments;
        bool scaled = false;
        for (AVAssetTrackSegment *segment in segments) {
            CMTimeMapping m = segment.timeMapping;
            if (!CMTIMERANGE_IS_VALID(m.target) || !CMTIME_IS_NUMERIC(m.target.start)
                || !CMTIME_IS_NUMERIC(m.target.duration) || CMTimeCompare(m.target.duration, kCMTimeZero) <= 0) return;
            if (segment.empty) continue;
            if (!CMTIME_IS_NUMERIC(m.source.start) || !CMTIME_IS_NUMERIC(m.source.duration)
                || CMTimeCompare(m.source.duration, kCMTimeZero) <= 0) return;
            scaled |= CMTimeCompare(m.source.duration, m.target.duration) != 0;
        }
        if (!scaled) return;
        for (AVAssetTrackSegment *segment in segments) {
            CMTimeMapping m = segment.timeMapping;
            append(context, CMTimeGetSeconds(m.target.start) * 1000,
                CMTimeGetSeconds(CMTimeRangeGetEnd(m.target)) * 1000,
                segment.empty ? -1 : CMTimeGetSeconds(m.source.start) * 1000,
                segment.empty ? 1 : CMTimeGetSeconds(m.source.duration) / CMTimeGetSeconds(m.target.duration));
        }
    }
}

extern "C" bool tarantino_movie_presentation(const char *path, double *start_ms, double *duration_ms, double *video_end_ms, bool *axis_reflection) {
    @autoreleasepool {
        NSURL *url = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil];
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:@{
            AVURLAssetPreferPreciseDurationAndTimingKey: @YES }];
        AVAssetTrack *track = [asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
        CMTime start = firstVideoTimeAfterEmptyEdit(track);
        AVAssetTrackSegment *last = track.segments.lastObject;
        if (!last) return false;
        CGAffineTransform transform = track.preferredTransform;
        // WebKit uploads horizontally and vertically reflected tracks with the axes exchanged.
        *axis_reflection = transform.a * transform.d < 0
            && transform.b == 0 && transform.c == 0;
        *start_ms = CMTIME_IS_NUMERIC(start) ? CMTimeGetSeconds(start) * 1000.0 : 0.0;
        *video_end_ms = CMTimeGetSeconds(CMTimeRangeGetEnd(last.timeMapping.target)) * 1000.0;
        *duration_ms = CMTimeGetSeconds(moviePresentationEnd(asset)) * 1000.0;
        return std::isfinite(*start_ms) && std::isfinite(*duration_ms)
            && std::isfinite(*video_end_ms) && *video_end_ms > 0 && *duration_ms > *start_ms;
    }
}

extern "C" unsigned char *tarantino_video_frame(const char *path, double time_ms,
    unsigned int width, bool lossless, size_t *length, char *error, size_t capacity) {
    @autoreleasepool {
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:
            [NSURL fileURLWithPath:[NSString stringWithUTF8String:path]] options:nil];
        AVAssetImageGenerator *generator = [AVAssetImageGenerator assetImageGeneratorWithAsset:asset];
        generator.appliesPreferredTrackTransform = YES;
        generator.maximumSize = CGSizeMake(width, 0);
        generator.requestedTimeToleranceBefore = kCMTimeZero;
        generator.requestedTimeToleranceAfter = kCMTimeZero;
        NSError *failure = nil;
        // Preserve fractional frame boundaries on both 90 kHz and 60 kHz media clocks.
        constexpr CMTimeScale ticksPerSecond = 720000000;
        double ticks = time_ms * (ticksPerSecond / 1000);
        if (!std::isfinite(ticks) || ticks < 0 || ticks >= static_cast<double>(INT64_MAX)) {
            snprintf(error, capacity, "Invalid video frame timestamp");
            return nullptr;
        }
        CMTime requested = CMTimeMake(std::llround(ticks), ticksPerSecond);
        CGImageRef image = [generator copyCGImageAtTime:requested
            actualTime:nil error:&failure];
        if (!image) {
            AVAssetTrack *track = [asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
            AVAssetTrackSegment *last = track.segments.lastObject;
            CMTime end = last ? CMTimeRangeGetEnd(last.timeMapping.target) : kCMTimeInvalid;
            CMTime movieEnd = moviePresentationEnd(asset);
            if (last && !last.empty && CMTIME_IS_NUMERIC(end) && CMTIME_IS_NUMERIC(movieEnd)
                && CMTimeCompare(requested, end) >= 0 && CMTimeCompare(requested, movieEnd) < 0) {
                // Export extends the final picture while the remaining audio plays.
                CMTime inside = CMTimeSubtract(end, CMTimeMake(1, ticksPerSecond));
                image = [generator copyCGImageAtTime:inside actualTime:nil error:&failure];
            } else {
                image = copyEmptyOpeningFrame(track, requested, width);
            }
        }
        if (!image) {
            snprintf(error, capacity, "%s", (failure.localizedDescription ?: @"No video frame at requested time").UTF8String);
            return nullptr;
        }
        NSMutableData *data = [NSMutableData data];
        CGImageDestinationRef destination = CGImageDestinationCreateWithData(
            (__bridge CFMutableDataRef)data, lossless ? CFSTR("public.png") : CFSTR("public.jpeg"), 1, nullptr);
        if (!destination) {
            CGImageRelease(image);
            snprintf(error, capacity, "Could not create frame encoder");
            return nullptr;
        }
        CGImageDestinationAddImage(destination, image, (__bridge CFDictionaryRef)@{
            (__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @0.9});
        bool encoded = CGImageDestinationFinalize(destination);
        CFRelease(destination);
        CGImageRelease(image);
        unsigned char *bytes = encoded ? static_cast<unsigned char *>(malloc(data.length)) : nullptr;
        if (!bytes) {
            snprintf(error, capacity, "Could not encode video frame");
            return nullptr;
        }
        memcpy(bytes, data.bytes, data.length);
        *length = data.length;
        return bytes;
    }
}

extern "C" void tarantino_video_frame_free(unsigned char *bytes) { free(bytes); }
