#pragma once

#include <string>
#include <unordered_map>
#include <thread>
#include <mutex>
#include <chrono>
#include <functional>
#include <vector>
#include <SDL2/SDL.h>
#include <SDL2/SDL_image.h>
#include "core/types.hpp"
#include "frontend/initerror.hpp"

using namespace std::chrono_literals;

extern uint8_t rgba[220*176*4];

class SDL
{
    SDL_Window * m_window = nullptr;
    SDL_Renderer * m_renderer = nullptr;
    SDL_Texture * m_texture = nullptr;

    std::unordered_map<int, SDL_Joystick*> joysticks;
    using EventHandler = std::function<void()>; // void (*)();
    std::vector< EventHandler > eventHandlers;

    u32 gifNum = 0;
    u32 delay = 2;
    bool recording = false;
    bool canTakeScreenshot = false;
    
    std::mutex eventmut;
    std::mutex gifmut;

    // Queue an action to run on the emulation thread.
    void post(EventHandler handler);

#ifdef POKITTO_ENABLE_MENU
    bool integerScale = true;
    bool fullscreen = false;
    bool showStats = false;
    bool showControlsWindow = false;
    bool showAboutWindow = false;
    float menuVolume = 1.0f;
    bool menuMuted = false;
    u32 fps = 0;
    u32 fpsFrames = 0;
    u32 fpsStart = 0;
    u32 lastIdleDraw = 0;
    std::vector<std::string> recentRoms;

    void drawMenu();
    void updateFps();
    void openRom(const std::string &path);
    void pushRomDialog();
    void pushSdImageDialog(bool save);
    void pushEepromDialog(bool save);
#endif

public:
    u32 screenshot = 0;
    SDL_Surface *vscreen = nullptr;
    SDL_Surface *vscreen2x = nullptr;
    bool useScale2X = false;

    SDL( Uint32 flags = 0 );
    void toggleRecording();
    virtual ~SDL();
    void draw();
    void savePNG();

    // Destination rectangle for the emulated picture inside the window.
    SDL_Rect viewport();

    void checkEvents();
    void emitEvents();
};
