#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

bool loadBin(const std::string& fileName);
bool loadBin(const std::vector<uint8_t>& file);
bool loadBin(const uint8_t* data, size_t size);
