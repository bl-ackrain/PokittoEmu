#pragma once

#include <SDL2/SDL.h>

#include "core/types.hpp"

namespace AUDIO_SDL {
    bool init(u32 sampleRate);
    void shutdown();

    // Output volume in [0, 1]. Thread-safe: applied by the audio callback.
    void setVolume(float volume);
    float volume();
}
