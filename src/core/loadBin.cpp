#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <vector>

#include "core/cpu.hpp"
#include "core/loadBin.hpp"
#include "core/sys.hpp"
#include "core/state.hpp"

namespace {

struct BinHeader {
    uint32_t id;
    uint32_t size;
};

constexpr u32 kFlashSize = sizeof(MMU::flash);

bool loadFlashBytes(const uint8_t* data, size_t size) {
    const u32 targetAddr = SYS::vtorReset;
    if (targetAddr >= kFlashSize)
        return false;

    const size_t space = kFlashSize - targetAddr;
    const size_t count = std::min(size, space);
    if (count == 0)
        return false;

    std::memcpy(MMU::flash + targetAddr, data, count);
    return true;
}

} // namespace

bool loadBin(const std::string& fileName) {
    FILE* fp = std::fopen(fileName.c_str(), "rb");
    if (!fp)
        return false;

    BinHeader header{};
    bool loaded = false;

    while (std::fread(&header, sizeof(header), 1, fp) == 1) {
        if (header.id > 0x10000000) {
            if (std::fseek(fp, -8, SEEK_CUR) != 0)
                break;

            const u32 targetAddr = SYS::vtorReset;
            if (targetAddr >= kFlashSize)
                break;

            const size_t space = kFlashSize - targetAddr;
            const size_t n = std::fread(MMU::flash + targetAddr, 1, space, fp);
            loaded = n > 0;
            break;
        }

        if (std::fseek(fp, long(header.size), SEEK_CUR) != 0)
            break;
    }

    std::fclose(fp);
    return loaded;
}

bool loadBin(const uint8_t* data, size_t size) {
    if (!data || size == 0)
        return false;

    const u64 fileSize = size;
    u64 cursor = 0;

    while (cursor + sizeof(BinHeader) <= fileSize) {
        BinHeader header{};
        std::memcpy(&header, &data[cursor], sizeof(header));

        if (header.id > 0x10000000) {
            return loadFlashBytes(&data[cursor], size_t(fileSize - cursor));
        }

        cursor += sizeof(BinHeader);
        if (header.size > fileSize - cursor)
            return false;
        cursor += header.size;
    }

    return false;
}

bool loadBin(const std::vector<uint8_t>& file) {
    return loadBin(file.data(), file.size());
}
