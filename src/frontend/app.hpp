#pragma once

#include <atomic>

#include "core/types.hpp"

// Shared state and actions between the native frontend entry point (main.cpp),
// the SDL window (sdl.cpp) and the ImGui menu (menu.cpp).

// Emulation speed multiplier: 1 = real time, 2/4 = faster, 0 = unlimited.
// Read by the emulation loop, written by the menu.
extern std::atomic<u32> speedMultiplier;

// The functions below must run on the emulation thread; queue them with
// SDL::post().

// Load a ROM or archive (.bin/.pop/.zip), replacing the running game.
bool loadRomFile(const std::string &path);
// Replace the SD card image from a FAT image file.
void loadSdImageFile(const std::string &path);
// Load an EEPROM image into the emulated flash.
void loadEepromFile(const std::string &path);
// Write the current SD card / EEPROM contents to a file.
void saveSdImageFile(const std::string &path);
void saveEepromFile(const std::string &path);
// Restart the SDL audio device at a new sample rate.
void setAudioSampleRate(u32 rate);
