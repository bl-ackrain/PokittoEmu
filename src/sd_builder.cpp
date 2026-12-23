#include <cstring>
#include <string>
#include <vector>

#include "sd.hpp"
#include "types.hpp"
#include "./ChaN/fileff.h"

bool initYAPFS(std::vector<uint8_t>& storage);

namespace {

constexpr u32 kMinImageSize = 64 * 1024;
constexpr u32 kMaxImageSize = 128 * 1024 * 1024;

std::vector<uint8_t> builderStorage;
bool builderActive = false;

bool normalizePath(const char* input, std::string& out) {
    if (!input)
        return false;

    out.clear();
    const char* p = input;
    while (*p) {
        while (*p == '/' || *p == '\\')
            ++p;
        const char* start = p;
        while (*p && *p != '/' && *p != '\\')
            ++p;

        const size_t len = size_t(p - start);
        if (len == 0)
            continue;
        if (len == 1 && start[0] == '.')
            continue;
        if (len == 2 && start[0] == '.' && start[1] == '.')
            return false;

        for (size_t i = 0; i < len; ++i) {
            const unsigned char c = static_cast<unsigned char>(start[i]);
            if (c < 0x20 || c == ':')
                return false;
        }

        if (!out.empty())
            out.push_back('/');
        out.append(start, len);
        if (out.size() > 512)
            return false;
    }

    return !out.empty();
}

bool makeDirectory(const std::string& path) {
    const YAPFS::FRESULT result = YAPFS::f_mkdir(path.c_str());
    return result == YAPFS::FR_OK || result == YAPFS::FR_EXIST;
}

bool ensureParentDirectories(const std::string& path) {
    size_t pos = 0;
    while (true) {
        const size_t slash = path.find('/', pos);
        if (slash == std::string::npos)
            break;

        const std::string dir = path.substr(0, slash);
        if (!dir.empty() && !makeDirectory(dir))
            return false;
        pos = slash + 1;
    }
    return true;
}

} // namespace

namespace SD {

bool beginImage(u32 size) {
    abortImage();

    if (size < kMinImageSize || size > kMaxImageSize)
        return false;
    if ((size & 511u) != 0)
        size = (size + 511u) & ~511u;

    builderStorage.assign(size, 0);
    if (!initYAPFS(builderStorage)) {
        abortImage();
        return false;
    }

    builderActive = true;
    return true;
}

bool addDirectory(const char* path) {
    if (!builderActive)
        return false;

    std::string normalized;
    if (!normalizePath(path, normalized))
        return false;
    if (!ensureParentDirectories(normalized))
        return false;
    return makeDirectory(normalized);
}

bool addFile(const char* path, const u8* data, u32 size) {
    if (!builderActive || (size > 0 && !data))
        return false;

    std::string normalized;
    if (!normalizePath(path, normalized))
        return false;
    if (!ensureParentDirectories(normalized))
        return false;

    YAPFS::FIL file;
    std::memset(&file, 0, sizeof(file));
    if (YAPFS::f_open(&file, normalized.c_str(),
                      FA_READ | FA_WRITE | FA_CREATE_ALWAYS) != YAPFS::FR_OK)
        return false;

    bool ok = true;
    const u8* cursor = data;
    u32 remaining = size;
    while (remaining > 0) {
        const u32 chunk = remaining > (1u << 20) ? (1u << 20) : remaining;
        YAPFS::UINT written = 0;
        const YAPFS::FRESULT result = YAPFS::f_write(&file, cursor, chunk, &written);
        if (result != YAPFS::FR_OK || written == 0) {
            ok = false;
            break;
        }
        cursor += written;
        remaining -= written;
    }

    if (YAPFS::f_close(&file) != YAPFS::FR_OK)
        ok = false;
    return ok;
}

bool finishImage() {
    if (!builderActive)
        return false;

    const bool ok = SD::loadImage(builderStorage.data(), u32(builderStorage.size()));
    abortImage();
    return ok;
}

void abortImage() {
    builderActive = false;
    std::vector<uint8_t>().swap(builderStorage);
}

} // namespace SD
