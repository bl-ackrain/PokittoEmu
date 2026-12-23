#pragma once

#include <cstdint>
#include <vector>

// Helpers that connect FatFs to the in-memory SD card image used by the
// emulator (archive extraction and the browser-side SD image builder).

// Attach `image` to FatFs and mount it. The image must already contain a FAT
// volume; its contents are not modified.
bool mountYAPFS(std::vector<uint8_t> &image);

// Attach `image` to FatFs, mount it and format it with a fresh FAT volume.
bool initYAPFS(std::vector<uint8_t> &image);

// Detach the current image from FatFs.
void unmountYAPFS();
