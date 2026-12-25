/****************************************************************************
Copyright (c) 2016 Chukong Technologies Inc.
Copyright (c) 2017-2018 Xiamen Yaji Software Co., Ltd.

http://www.cocos2d-x.org

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
****************************************************************************/

#include "audio/openharmony/AudioDecoderAac.h"

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <array>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <queue>

#include <multimedia/player_framework/native_avbuffer.h>
#include <multimedia/player_framework/native_avcodec_audiocodec.h>
#include <multimedia/player_framework/native_avdemuxer.h>
#include <multimedia/player_framework/native_avsource.h>

namespace cc {
namespace {

// AudioDecoder multiplies int frame counts by the sample width during resampling and interleaving.
constexpr auto MAX_FRAMES = std::numeric_limits<int>::max() / 16;

template <auto Destroy, class T>
auto owned(T *value) {
    return std::unique_ptr<T, decltype(Destroy)>(value, Destroy);
}

struct FileRange {
    int fd{-1};
    off_t offset{0};
    off_t length{0};

    ~FileRange() {
        if (fd >= 0) {
            close(fd);
        }
    }
};

struct OutputFormat {
    int32_t channels{0};
    int32_t rate{0};
    int32_t format{-1};

    explicit OutputFormat(OH_AVFormat *description = nullptr) {
        if (description) {
            OH_AVFormat_GetIntValue(description, OH_MD_KEY_AUD_CHANNEL_COUNT, &channels);
            OH_AVFormat_GetIntValue(description, OH_MD_KEY_AUD_SAMPLE_RATE, &rate);
            OH_AVFormat_GetIntValue(description, OH_MD_KEY_AUDIO_SAMPLE_FORMAT, &format);
        }
    }

    bool supported() const {
        return (channels == 1 || channels == 2) && rate > 0 && format == SAMPLE_S16LE;
    }
};

// Count encoded ADTS samples independently of decoder flush output. Audio at zero amplitude is still part of the clip.
class AdtsSampleCount {
public:
    explicit AdtsSampleCount(OH_AVFormat *track) {
        int32_t adts = 0;
        _known = OH_AVFormat_GetIntValue(track, OH_MD_KEY_AAC_IS_ADTS, &adts) && adts == 1;
    }

    void add(OH_AVBuffer *buffer, const OH_AVCodecBufferAttr &attr) {
        if (!_known || attr.size == 0) {
            return;
        }
        const auto *base = OH_AVBuffer_GetAddr(buffer);
        if (!base || attr.size < 0 || attr.offset < 0 ||
            static_cast<int64_t>(attr.offset) + attr.size > OH_AVBuffer_GetCapacity(buffer)) {
            _known = false;
            return;
        }
        const auto *p = base + attr.offset;
        int remaining = attr.size;
        while (remaining > 0) {
            if (remaining < 7 || p[0] != 0xff || (p[1] & 0xf6) != 0xf0) {
                _known = false;
                return;
            }
            constexpr std::array<int, 13> SAMPLE_RATES{
                96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350};
            const unsigned rateIndex = (p[2] >> 2) & 0x0f;
            const int frameBytes = ((p[3] & 3) << 11) | (p[4] << 3) | (p[5] >> 5);
            if (rateIndex >= SAMPLE_RATES.size() || frameBytes < 7 || frameBytes > remaining ||
                (_rate && _rate != SAMPLE_RATES[rateIndex])) {
                _known = false;
                return;
            }
            _rate = SAMPLE_RATES[rateIndex];
            _samples += 1024 * (1 + (p[6] & 3)); // raw_data_blocks in this ADTS frame
            p += frameBytes;
            remaining -= frameBytes;
        }
    }

    void trimPadding(const OutputFormat &format, ccstd::vector<char> &pcm) const {
        // HE-AAC can output twice the sample rate signalled in the ADTS header.
        if (!_known || !_samples || (format.rate != _rate && format.rate != 2 * _rate)) {
            return;
        }
        const auto bytesPerFrame = format.channels * sizeof(int16_t);
        const auto rateRatio = format.rate / _rate;
        if (_samples <= (pcm.size() / bytesPerFrame) / rateRatio) {
            pcm.resize(static_cast<size_t>(_samples) * rateRatio * bytesPerFrame);
        }
    }

private:
    bool _known{false};
    int _rate{0};
    uint64_t _samples{0};
};

enum class EventType { INPUT,
                       OUTPUT,
                       FORMAT,
                       ERROR };

struct CodecEvent {
    EventType type;
    uint32_t index{};
    OH_AVBuffer *buffer{};
    OutputFormat format{};
};

class CodecEvents {
public:
    void push(CodecEvent event) {
        std::lock_guard<std::mutex> lock(_mutex);
        _events.push(event);
        _ready.notify_one();
    }

    bool next(CodecEvent &event) {
        std::unique_lock<std::mutex> lock(_mutex);
        if (!_ready.wait_for(lock, std::chrono::seconds(5), [this] { return !_events.empty(); })) {
            return false;
        }
        event = _events.front();
        _events.pop();
        return true;
    }

private:
    std::mutex _mutex;
    std::condition_variable _ready;
    std::queue<CodecEvent> _events;
};

const OH_AVCodecCallback CALLBACKS{
    [](OH_AVCodec *, int32_t, void *user) {
        static_cast<CodecEvents *>(user)->push({EventType::ERROR});
    },
    [](OH_AVCodec *, OH_AVFormat *format, void *user) {
        static_cast<CodecEvents *>(user)->push({EventType::FORMAT, 0, nullptr, OutputFormat(format)});
    },
    [](OH_AVCodec *, uint32_t index, OH_AVBuffer *buffer, void *user) {
        static_cast<CodecEvents *>(user)->push({EventType::INPUT, index, buffer});
    },
    [](OH_AVCodec *, uint32_t index, OH_AVBuffer *buffer, void *user) {
        static_cast<CodecEvents *>(user)->push({EventType::OUTPUT, index, buffer});
    },
};

bool drain(OH_AVCodec *codec, CodecEvents &events, OH_AVDemuxer *demuxer, uint32_t track,
           OutputFormat &format, ccstd::vector<char> &pcm, AdtsSampleCount &sampleCount) {
    bool inputEnded = false;
    CodecEvent event{};
    while (events.next(event)) {
        OH_AVCodecBufferAttr attr{};
        switch (event.type) {
            case EventType::ERROR:
                return false;
            case EventType::FORMAT:
                // A single PcmData cannot represent a change of format midway through a clip.
                if (!pcm.empty() && (format.rate != event.format.rate || format.channels != event.format.channels ||
                                     format.format != event.format.format)) {
                    return false;
                }
                format = event.format;
                break;
            case EventType::INPUT:
                if (inputEnded) {
                    break;
                }
                if (OH_AVDemuxer_ReadSampleBuffer(demuxer, track, event.buffer) != AV_ERR_OK ||
                    OH_AVBuffer_GetBufferAttr(event.buffer, &attr) != AV_ERR_OK) {
                    return false;
                }
                sampleCount.add(event.buffer, attr);
                if (OH_AudioCodec_PushInputBuffer(codec, event.index) != AV_ERR_OK) {
                    return false;
                }
                inputEnded = (attr.flags & AVCODEC_BUFFER_FLAGS_EOS) != 0;
                break;
            case EventType::OUTPUT:
                if (OH_AVBuffer_GetBufferAttr(event.buffer, &attr) != AV_ERR_OK || attr.size < 0) {
                    return false;
                }
                if (attr.size > 0) {
                    if (!format.supported() && pcm.empty()) {
                        auto description = owned<OH_AVFormat_Destroy>(OH_AudioCodec_GetOutputDescription(codec));
                        format = OutputFormat(description.get());
                    }
                    const auto *data = OH_AVBuffer_GetAddr(event.buffer);
                    if (!format.supported() || !data || attr.offset < 0 ||
                        static_cast<int64_t>(attr.offset) + attr.size > OH_AVBuffer_GetCapacity(event.buffer) ||
                        attr.size % (format.channels * sizeof(int16_t)) != 0) {
                        return false;
                    }
                    const size_t maxBytes = static_cast<size_t>(MAX_FRAMES) * format.channels * sizeof(int16_t);
                    if (static_cast<size_t>(attr.size) > maxBytes - pcm.size()) {
                        return false;
                    }
                    pcm.insert(pcm.end(), data + attr.offset, data + attr.offset + attr.size);
                }
                if (OH_AudioCodec_FreeOutputBuffer(codec, event.index) != AV_ERR_OK) {
                    return false;
                }
                if (attr.flags & AVCODEC_BUFFER_FLAGS_EOS) {
                    return inputEnded && !pcm.empty();
                }
                break;
        }
    }
    return false;
}

bool decodeTrack(OH_AVDemuxer *demuxer, uint32_t track, OH_AVFormat *description, PcmData &result, int outputRate) {
    // Keep callback state alive until the codec is destroyed, including on every failure path.
    CodecEvents events;
    auto codec = owned<OH_AudioCodec_Destroy>(OH_AudioCodec_CreateByMime(OH_AVCODEC_MIMETYPE_AUDIO_AAC, false));
    if (!codec || OH_AVDemuxer_SelectTrackByID(demuxer, track) != AV_ERR_OK ||
        !OH_AVFormat_SetIntValue(description, OH_MD_KEY_AUDIO_SAMPLE_FORMAT, SAMPLE_S16LE) ||
        OH_AudioCodec_RegisterCallback(codec.get(), CALLBACKS, &events) != AV_ERR_OK ||
        OH_AudioCodec_Configure(codec.get(), description) != AV_ERR_OK ||
        OH_AudioCodec_Prepare(codec.get()) != AV_ERR_OK || OH_AudioCodec_Start(codec.get()) != AV_ERR_OK) {
        return false;
    }

    OutputFormat format;
    AdtsSampleCount sampleCount(description);
    auto pcm = std::make_shared<ccstd::vector<char>>();
    const bool complete = drain(codec.get(), events, demuxer, track, format, *pcm, sampleCount);
    if (OH_AudioCodec_Stop(codec.get()) != AV_ERR_OK || !complete) {
        return false;
    }

    sampleCount.trimPadding(format, *pcm);
    const auto frames = pcm->size() / (sizeof(int16_t) * format.channels);
    if (outputRate <= 0) {
        return false;
    }
    const auto resampledFrames = static_cast<int64_t>(frames) * outputRate / format.rate;
    if (resampledFrames <= 0 || resampledFrames > MAX_FRAMES) {
        return false;
    }

    result.pcmBuffer = std::move(pcm);
    result.numChannels = format.channels;
    result.sampleRate = format.rate;
    result.bitsPerSample = 16;
    result.containerSize = 16;
    result.channelMask = format.channels == 1 ? SL_SPEAKER_FRONT_CENTER : SL_SPEAKER_FRONT_LEFT | SL_SPEAKER_FRONT_RIGHT;
    result.endianness = SL_BYTEORDER_LITTLEENDIAN;
    result.numFrames = static_cast<int>(frames);
    result.duration = static_cast<float>(frames) / static_cast<float>(format.rate);
    return true;
}

} // namespace

bool AudioDecoderAac::decodeToPcm() {
    if (_url.empty()) {
        return false;
    }
    FileRange file;
    if (_url.front() == '/') {
        file.fd = open(_url.c_str(), O_RDONLY | O_CLOEXEC);
        struct stat info {};
        if (file.fd < 0 || fstat(file.fd, &info) != 0) {
            return false;
        }
        file.length = info.st_size;
    } else if (_fdGetter) {
        file.fd = _fdGetter(_url, &file.offset, &file.length);
    }
    if (file.fd < 0 || file.offset < 0 || file.length <= 0) {
        return false;
    }
    auto source = owned<OH_AVSource_Destroy>(OH_AVSource_CreateWithFD(file.fd, file.offset, file.length));
    if (!source) {
        return false;
    }
    auto metadata = owned<OH_AVFormat_Destroy>(OH_AVSource_GetSourceFormat(source.get()));
    int32_t count = 0;
    if (!metadata || !OH_AVFormat_GetIntValue(metadata.get(), OH_MD_KEY_TRACK_COUNT, &count)) {
        return false;
    }
    auto demuxer = owned<OH_AVDemuxer_Destroy>(OH_AVDemuxer_CreateWithSource(source.get()));
    if (!demuxer) {
        return false;
    }
    for (int32_t i = 0; i < count; ++i) {
        auto track = owned<OH_AVFormat_Destroy>(OH_AVSource_GetTrackFormat(source.get(), i));
        const char *mime = nullptr;
        if (track && OH_AVFormat_GetStringValue(track.get(), OH_MD_KEY_CODEC_MIME, &mime) && mime &&
            std::strcmp(mime, OH_AVCODEC_MIMETYPE_AUDIO_AAC) == 0) {
            return decodeTrack(demuxer.get(), i, track.get(), _result, _sampleRate);
        }
    }
    return false;
}

} // namespace cc
