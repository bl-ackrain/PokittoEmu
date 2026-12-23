#pragma once

#include <string>

#include <SDL2/SDL.h>

// Save a 16-bit RGB565 SDL surface as an 8-bit RGB PNG.
// Returns false when the file could not be written.
bool saveSurfacePng(SDL_Surface *surface, const std::string &path);
