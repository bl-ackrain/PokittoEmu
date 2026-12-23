// PNG screenshots without SDL2_image: convert the emulator's RGB565 surface
// to RGB and encode it with the vendored stb_image_write.

#define STB_IMAGE_WRITE_IMPLEMENTATION
#include "third_party/stb/stb_image_write.h"

#include "frontend/screenshot.hpp"

#include <cstdint>
#include <vector>

bool saveSurfacePng(SDL_Surface *surface, const std::string &path) {
    if (!surface || !surface->pixels || surface->w <= 0 || surface->h <= 0)
        return false;

    const int width = surface->w;
    const int height = surface->h;
    std::vector<uint8_t> rgb(size_t(width) * height * 3);

    const uint16_t *pixels = static_cast<const uint16_t *>(surface->pixels);
    const size_t pitch = size_t(surface->pitch) / sizeof(uint16_t);
    uint8_t *out = rgb.data();

    for (int y = 0; y < height; ++y) {
        for (int x = 0; x < width; ++x) {
            const uint16_t color = pixels[size_t(y) * pitch + x];
            // RGB565 -> RGB888 with bit replication for full range.
            const uint8_t r = uint8_t((color >> 11) & 0x1F);
            const uint8_t g = uint8_t((color >> 5) & 0x3F);
            const uint8_t b = uint8_t(color & 0x1F);
            *out++ = uint8_t((r << 3) | (r >> 2));
            *out++ = uint8_t((g << 2) | (g >> 4));
            *out++ = uint8_t((b << 3) | (b >> 2));
        }
    }

    return stbi_write_png(path.c_str(), width, height, 3, rgb.data(), width * 3) != 0;
}
