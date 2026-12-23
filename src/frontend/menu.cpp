// ImGui menu bar for the native frontend: ROM/archive loading, SD image and
// EEPROM import/export, emulation speed, video/audio options and statistics.

#include "frontend/sdl.hpp"

#ifdef POKITTO_ENABLE_MENU

#include <algorithm>
#include <string>
#include <vector>

#include "imgui.h"
#include "imgui_impl_sdl2.h"
#include "imgui_impl_sdlrenderer2.h"
#include "portable-file-dialogs.h"

#include "core/audio.hpp"
#include "core/mmu.hpp"
#include "core/screen.hpp"
#include "core/sd.hpp"
#include "core/state.hpp"
#include "frontend/app.hpp"
#include "frontend/audio_sdl.hpp"

extern volatile EmuState emustate;
extern volatile bool hasQuit;
extern std::string srcPath;

extern "C" void reset();

namespace {

std::string withExtension(const std::string &path, const std::string &extension) {
    std::string base = path;
    const size_t slash = base.find_last_of("/\\");
    const size_t dot = base.find_last_of('.');
    if (dot != std::string::npos && (slash == std::string::npos || dot > slash))
        base = base.substr(0, dot);
    return base + extension;
}

} // namespace

void SDL::openRom(const std::string &path) {
    recentRoms.erase(std::remove(recentRoms.begin(), recentRoms.end(), path),
                     recentRoms.end());
    recentRoms.insert(recentRoms.begin(), path);
    if (recentRoms.size() > 5)
        recentRoms.resize(5);

    post([path]() { loadRomFile(path); });
}

void SDL::pushRomDialog() {
    const std::vector<std::string> selection =
        pfd::open_file("Load ROM", "",
                       {"Pokitto ROMs", "*.bin *.pop *.zip", "All files", "*"})
            .result();
    if (!selection.empty())
        openRom(selection[0]);
}

void SDL::pushSdImageDialog(bool save) {
    if (save) {
        const std::string path =
            pfd::save_file("Save SD image", withExtension(srcPath, ".img"),
                           {"SD card images", "*.img *.bin", "All files", "*"})
                .result();
        if (!path.empty())
            post([path]() { saveSdImageFile(path); });
    } else {
        const std::vector<std::string> selection =
            pfd::open_file("Load SD image", "",
                           {"SD card images", "*.img *.bin", "All files", "*"})
                .result();
        if (!selection.empty()) {
            const std::string path = selection[0];
            post([path]() { loadSdImageFile(path); });
        }
    }
}

void SDL::pushEepromDialog(bool save) {
    if (save) {
        const std::string path =
            pfd::save_file("Save EEPROM", withExtension(srcPath, ".eeprom"),
                           {"EEPROM images", "*.eeprom *.bin", "All files", "*"})
                .result();
        if (!path.empty())
            post([path]() { saveEepromFile(path); });
    } else {
        const std::vector<std::string> selection =
            pfd::open_file("Load EEPROM", "",
                           {"EEPROM images", "*.eeprom *.bin", "All files", "*"})
                .result();
        if (!selection.empty()) {
            const std::string path = selection[0];
            post([path]() { loadEepromFile(path); });
        }
    }
}

void SDL::updateFps() {
    fpsFrames++;
    const u32 now = SDL_GetTicks();
    if (now - fpsStart >= 1000) {
        fps = fpsFrames * 1000 / (now - fpsStart);
        fpsFrames = 0;
        fpsStart = now;
    }
}

void SDL::drawMenu() {
    ImGui_ImplSDLRenderer2_NewFrame();
    ImGui_ImplSDL2_NewFrame();
    ImGui::NewFrame();

    const bool paused = emustate != EmuState::RUNNING;

    if (ImGui::BeginMainMenuBar()) {
        if (ImGui::BeginMenu("File")) {
            if (ImGui::MenuItem("Load ROM..."))
                pushRomDialog();

            if (ImGui::BeginMenu("Recent ROMs", !recentRoms.empty())) {
                for (const std::string &rom : recentRoms) {
                    if (ImGui::MenuItem(rom.c_str()))
                        openRom(rom);
                }
                ImGui::EndMenu();
            }

            ImGui::Separator();
            if (ImGui::MenuItem("Load SD Image..."))
                pushSdImageDialog(false);
            if (ImGui::MenuItem("Load EEPROM..."))
                pushEepromDialog(false);
            if (ImGui::MenuItem("Save SD Image...", nullptr, false, SD::length != 0))
                pushSdImageDialog(true);
            if (ImGui::MenuItem("Save EEPROM..."))
                pushEepromDialog(true);

            ImGui::Separator();
            if (ImGui::MenuItem("Screenshot", "F2")) {
                screenshot = 1;
                SCREEN::dirty = true;
            }
            if (ImGui::MenuItem("Record GIF", "F3", recording))
                toggleRecording();
            ImGui::Separator();
            if (ImGui::MenuItem("Quit", "Esc"))
                hasQuit = true;
            ImGui::EndMenu();
        }

        if (ImGui::BeginMenu("Emulation")) {
            if (ImGui::MenuItem("Pause", "F8", paused)) {
                post([]() {
                    emustate = emustate == EmuState::RUNNING ? EmuState::STOPPED
                                                            : EmuState::RUNNING;
                });
            }
            if (ImGui::MenuItem("Reset", "F5"))
                post([]() { reset(); });

            ImGui::Separator();
            if (ImGui::BeginMenu("Speed")) {
                const u32 speed = speedMultiplier.load();
                if (ImGui::MenuItem("1x (real time)", nullptr, speed == 1))
                    speedMultiplier.store(1);
                if (ImGui::MenuItem("2x", nullptr, speed == 2))
                    speedMultiplier.store(2);
                if (ImGui::MenuItem("4x", nullptr, speed == 4))
                    speedMultiplier.store(4);
                if (ImGui::MenuItem("Unlimited", nullptr, speed == 0))
                    speedMultiplier.store(0);
                ImGui::EndMenu();
            }
            ImGui::EndMenu();
        }

        if (ImGui::BeginMenu("Video")) {
            if (ImGui::MenuItem("Scale2x", "W", useScale2X)) {
                useScale2X = !useScale2X;
                SDL_RenderSetLogicalSize(m_renderer, useScale2X ? 440 : 220,
                                        useScale2X ? 352 : 176);
                SCREEN::dirty = true;
            }
            if (ImGui::MenuItem("Integer Scaling", nullptr, integerScale)) {
                integerScale = !integerScale;
                SDL_RenderSetIntegerScale(m_renderer, integerScale ? SDL_TRUE : SDL_FALSE);
                SCREEN::dirty = true;
            }
            if (ImGui::MenuItem("Fullscreen", nullptr, fullscreen)) {
                fullscreen = !fullscreen;
                SDL_SetWindowFullscreen(m_window,
                                        fullscreen ? SDL_WINDOW_FULLSCREEN_DESKTOP : 0);
            }

            if (ImGui::BeginMenu("Window Size")) {
                for (u32 factor = 1; factor <= 6; ++factor) {
                    const std::string label =
                        std::to_string(factor) + "x (" + std::to_string(220 * factor) +
                        "x" + std::to_string(176 * factor) + ")";
                    if (ImGui::MenuItem(label.c_str()))
                        SDL_SetWindowSize(m_window, 220 * factor, 176 * factor);
                }
                ImGui::EndMenu();
            }
            ImGui::EndMenu();
        }

        if (ImGui::BeginMenu("Audio")) {
            if (ImGui::MenuItem("Mute", nullptr, menuMuted)) {
                menuMuted = !menuMuted;
                AUDIO_SDL::setVolume(menuMuted ? 0.0f : menuVolume);
            }

            float percent = menuVolume * 100.0f;
            if (ImGui::SliderFloat("Volume", &percent, 0.0f, 100.0f, "%.0f%%")) {
                menuVolume = percent / 100.0f;
                if (!menuMuted)
                    AUDIO_SDL::setVolume(menuVolume);
            }

            ImGui::Separator();
            if (ImGui::BeginMenu("Sample Rate")) {
                const u32 current = AUDIO::sampleRate();
                for (u32 rate : {8000u, 11025u, 22050u, 44100u, 48000u}) {
                    const std::string label = std::to_string(rate) + " Hz";
                    if (ImGui::MenuItem(label.c_str(), nullptr, current == rate))
                        post([rate]() { setAudioSampleRate(rate); });
                }
                ImGui::EndMenu();
            }
            ImGui::EndMenu();
        }

        if (ImGui::BeginMenu("Debug")) {
            const bool ignoreBadWrites = MMU::ignoreBadWrites != 0;
            if (ImGui::MenuItem("Ignore Bad Writes", nullptr, ignoreBadWrites)) {
                post([ignoreBadWrites]() {
                    MMU::ignoreBadWrites = ignoreBadWrites ? 0 : ~0u;
                });
            }
            if (ImGui::MenuItem("Show Statistics", nullptr, showStats))
                showStats = !showStats;
            ImGui::EndMenu();
        }

        if (ImGui::BeginMenu("Help")) {
            if (ImGui::MenuItem("Keyboard Shortcuts"))
                showControlsWindow = true;
            if (ImGui::MenuItem("About"))
                showAboutWindow = true;
            ImGui::EndMenu();
        }

        // Status line, right-aligned.
        const std::string status =
            std::string(paused ? "Paused" : "Running") + " | " +
            std::to_string(fps) + " FPS | " + srcPath;
        const float statusWidth = ImGui::CalcTextSize(status.c_str()).x;
        ImGui::SameLine(std::max(ImGui::GetWindowWidth() - statusWidth - 16.0f,
                                ImGui::GetCursorPosX()));
        ImGui::TextUnformatted(status.c_str());

        ImGui::EndMainMenuBar();
    }

    if (showStats) {
        ImGui::SetNextWindowSize(ImVec2(280, 0), ImGuiCond_FirstUseEver);
        if (ImGui::Begin("Statistics", &showStats)) {
            ImGui::Text("FPS: %u", fps);
            ImGui::Text("State: %s", paused ? "paused" : "running");
            const u32 speed = speedMultiplier.load();
            const std::string speedText = speed == 0 ? "unlimited" : std::to_string(speed) + "x";
            ImGui::Text("Speed: %s", speedText.c_str());
            ImGui::Text("Audio: %u Hz", AUDIO::sampleRate());
            ImGui::Text("SD image: %u KiB", SD::length / 1024);
            ImGui::Text("EEPROM: %s", MMU::eepromDirty ? "modified" : "clean");
        }
        ImGui::End();
    }

    if (showControlsWindow) {
        if (ImGui::Begin("Keyboard Shortcuts", &showControlsWindow)) {
            ImGui::TextUnformatted("Arrows / IJKL   D-pad");
            ImGui::TextUnformatted("A               A button");
            ImGui::TextUnformatted("S / B           B button");
            ImGui::TextUnformatted("D / C           C button");
            ImGui::TextUnformatted("F               Flash button");
            ImGui::TextUnformatted("W               Toggle Scale2x / window scale");
            ImGui::TextUnformatted("F2              Screenshot (PNG)");
            ImGui::TextUnformatted("F3              Toggle GIF recording");
            ImGui::TextUnformatted("F5              Reset");
            ImGui::TextUnformatted("F8              Pause / resume");
            ImGui::TextUnformatted("F10             Dump SD image (dump.img)");
            ImGui::TextUnformatted("Esc             Quit");
        }
        ImGui::End();
    }

    if (showAboutWindow) {
        if (ImGui::Begin("About PokittoEmu", &showAboutWindow)) {
            ImGui::TextUnformatted("PokittoEmu");
            ImGui::TextUnformatted("An emulator for the Pokitto DIY handheld game system.");
            ImGui::TextUnformatted("Native SDL2 frontend with ImGui interface.");
        }
        ImGui::End();
    }

    ImGui::Render();
    ImGui_ImplSDLRenderer2_RenderDrawData(ImGui::GetDrawData(), m_renderer);
}

#endif // POKITTO_ENABLE_MENU
