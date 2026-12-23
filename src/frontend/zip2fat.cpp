
#include <algorithm>
#include <cctype>
#include <cstring>
#include <iostream>
#include <string>
#include <vector>

#include "core/types.hpp"
#include "core/sd.hpp"

#include "third_party/FatFs/ff.h"
#include "third_party/FatFs/yapfs.hpp"
#include "third_party/miniz/miniz.h"

bool loadBin( const std::vector<uint8_t> &file );

namespace {

// Largest FAT image we are willing to build from an archive.
constexpr uint64_t kMaxImageSize = 128ull * 1024 * 1024;
// Largest entry we are willing to consider as the boot ROM.
constexpr mz_uint64 kMaxRomSize = 8ull * 1024 * 1024;

struct Entry {
    std::string path;
    mz_uint64 size;
    mz_uint index;
    bool isDirectory;
};

// Normalize an archive path the same way the web frontend does: forward
// slashes, no "." or ".." components, no drive/control characters.
bool normalizePath(const std::string &name, std::string &out) {
    out.clear();
    std::string part;
    auto flushPart = [&]() -> bool {
        if (!part.empty() && part != ".") {
            if (part == "..")
                return false;
            for (char c : part) {
                const unsigned char uc = static_cast<unsigned char>(c);
                if (uc < 0x20 || c == ':')
                    return false;
            }
            if (!out.empty())
                out.push_back('/');
            out += part;
        }
        part.clear();
        return out.size() <= 512;
    };
    for (char c : name) {
        if (c == '/' || c == '\\') {
            if (!flushPart())
                return false;
        } else {
            part.push_back(c);
        }
    }
    return flushPart() && !out.empty();
}

bool isJunkPath(const std::string &path) {
    std::string part;
    for (size_t i = 0; i <= path.size(); ++i) {
        if (i == path.size() || path[i] == '/') {
            if (part == "__MACOSX")
                return true;
            if (i == path.size()) {
                if (part == ".DS_Store" || part == "Thumbs.db" ||
                    (part.size() > 2 && part.compare(0, 2, "._") == 0))
                    return true;
            }
            part.clear();
        } else {
            part.push_back(path[i]);
        }
    }
    return false;
}

std::string lowerExtension(const std::string &path) {
    const size_t dot = path.rfind('.');
    if (dot == std::string::npos)
        return {};
    std::string ext = path.substr(dot + 1);
    std::transform(ext.begin(), ext.end(), ext.begin(),
                   [](unsigned char c) { return char(std::tolower(c)); });
    return ext;
}

bool makeDirectory(const std::string &path) {
    const FRESULT result = f_mkdir(path.c_str());
    return result == FR_OK || result == FR_EXIST;
}

bool ensureParentDirectories(const std::string &path) {
    size_t pos = 0;
    while (true) {
        const size_t slash = path.find('/', pos);
        if (slash == std::string::npos)
            break;
        if (!makeDirectory(path.substr(0, slash)))
            return false;
        pos = slash + 1;
    }
    return true;
}

struct WriteContext {
    FIL *file;
    bool ok;
};

size_t writeCallback(void *user, mz_uint64, const void *buffer, size_t length) {
    WriteContext *context = static_cast<WriteContext *>(user);
    UINT written = 0;
    if (f_write(context->file, buffer, UINT(length), &written) != FR_OK ||
        written != length) {
        context->ok = false;
        return 0;
    }
    return length;
}

} // namespace

bool convertFile(const std::string &zipFileName) {
    mz_zip_archive archive{};
    if (!mz_zip_reader_init_file(&archive, zipFileName.c_str(), 0)) {
        return false;
    }

    std::vector<Entry> entries;
    uint64_t totalSize = 0;

    const mz_uint count = mz_zip_reader_get_num_files(&archive);
    for (mz_uint i = 0; i < count; ++i) {
        mz_zip_archive_file_stat stat;
        if (!mz_zip_reader_file_stat(&archive, i, &stat))
            continue;

        std::string path;
        if (!normalizePath(stat.m_filename, path) || isJunkPath(path))
            continue;

        const bool isDirectory = stat.m_is_directory != 0;
        totalSize += (stat.m_uncomp_size | 0x1FF) + 1;
        entries.push_back({path, stat.m_uncomp_size, i, isDirectory});
    }

    totalSize += 1024 * 1024; // at least 1mb for free space + book keeping
    totalSize *= 2;          // error margin
    totalSize |= 0xFFFFF;    // round up to nearest MB
    totalSize++;

    if (totalSize > kMaxImageSize) {
        std::cerr << "Archive expands to more than " << (kMaxImageSize >> 20)
                  << " MiB; refusing to build an SD image." << std::endl;
        mz_zip_reader_end(&archive);
        return false;
    }

    std::vector<uint8_t> image;
    image.resize(size_t(totalSize));
    if (!initYAPFS(image)) {
        mz_zip_reader_end(&archive);
        return false;
    }

    bool binLoaded = false;
    bool ok = true;

    for (const Entry &entry : entries) {
        if (entry.isDirectory) {
            if (!ensureParentDirectories(entry.path) || !makeDirectory(entry.path)) {
                std::cerr << "Error creating directory " << entry.path << std::endl;
                ok = false;
            }
            continue;
        }

        if (!ensureParentDirectories(entry.path)) {
            std::cerr << "Error creating parent directory for " << entry.path << std::endl;
            ok = false;
            continue;
        }

        if (!binLoaded && entry.size <= kMaxRomSize) {
            const std::string ext = lowerExtension(entry.path);
            if (ext == "bin" || ext == "pop") {
                std::vector<uint8_t> data(size_t(entry.size));
                if (mz_zip_reader_extract_to_mem(&archive, entry.index, data.data(),
                                                data.size(), 0)) {
                    binLoaded = loadBin(data);
                }
            }
        }

        FIL file;
        if (f_open(&file, entry.path.c_str(),
                   FA_READ | FA_WRITE | FA_CREATE_ALWAYS) != FR_OK) {
            std::cerr << "Error creating " << entry.path << std::endl;
            ok = false;
            continue;
        }

        WriteContext context{&file, true};
        if (!mz_zip_reader_extract_to_callback(&archive, entry.index, writeCallback,
                                              &context, 0) ||
            !context.ok) {
            std::cerr << "Error extracting " << entry.path << std::endl;
            ok = false;
        }
        if (f_close(&file) != FR_OK)
            ok = false;
    }

    mz_zip_reader_end(&archive);

    if (!ok) {
        unmountYAPFS();
        return false;
    }

    SD::length = u32(image.size());
    SD::image = std::make_unique<u8[]>(image.size());
    std::memcpy(SD::image.get(), image.data(), image.size());
    unmountYAPFS();

    return binLoaded;
}
