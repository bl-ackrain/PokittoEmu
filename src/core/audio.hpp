#pragma once

#include "core/types.hpp"

namespace AUDIO {
    bool init(u32 sampleRate);
    void reset();

    void write(u8 data);
    void update();
    void checkHLE(u32 rate);

    // Pull up to `frames` mono 8-bit samples into `out`.
    // Returns the number of frames written.
    u32 read(u8* out, u32 frames);

    u32 sampleRate();
}
