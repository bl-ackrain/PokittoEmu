#include <iostream>
#include <SDL2/SDL.h>
#include "core/audio.hpp"
#include "frontend/audio_sdl.hpp"

namespace AUDIO_SDL {

    static SDL_AudioDeviceID dev = 0;

    bool init(u32 sampleRate) {
        if (dev)
            shutdown();

        if (sampleRate == 0)
            sampleRate = AUDIO::sampleRate();

        SDL_AudioSpec want{};
        SDL_AudioSpec have{};
        want.freq = int(sampleRate);
        want.format = AUDIO_U8;
        want.channels = 1;
        want.samples = 1024;
        want.callback = [](void*, Uint8* stream, int len) {
            AUDIO::read(stream, u32(len));
        };

        dev = SDL_OpenAudioDevice(nullptr, 0, &want, &have, 0);
        if (dev == 0) {
            std::cerr << "Error initializing audio: " << SDL_GetError() << std::endl;
            return false;
        }

        SDL_PauseAudioDevice(dev, 0);
        return true;
    }

    void shutdown() {
        if (dev) {
            SDL_CloseAudioDevice(dev);
            dev = 0;
        }
    }
}
