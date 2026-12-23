#include <cstdio>
#include <string>

#include "core/mmu.hpp"

bool loadEeprom(const std::string& fileName) {
    FILE* fp = std::fopen(fileName.c_str(), "rb");
    if (!fp)
        return false;

    const size_t count = std::fread(MMU::eeprom, 1, sizeof(MMU::eeprom), fp);
    std::fclose(fp);
    return count == sizeof(MMU::eeprom);
}

void writeEeprom(const std::string& fileName) {
    if (!MMU::eepromDirty)
        return;

    FILE* fp = std::fopen(fileName.c_str(), "wb");
    if (!fp)
        return;

    const size_t written = std::fwrite(MMU::eeprom, 1, sizeof(MMU::eeprom), fp);
    std::fclose(fp);

    if (written == sizeof(MMU::eeprom))
        MMU::eepromDirty = false;
}
