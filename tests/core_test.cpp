// Headless regression test for the emulator core (no SDL needed).
//
// Boots a ROM for a fixed number of emulated frames and compares a hash of the
// 220x176 RGB565 framebuffer against a known-good value. This catches
// regressions in the CPU, MMU, timers, screen and timing code without needing
// a display or an interactive session.
//
// Usage: pokitto_core_test [rom.bin]
//
// Run it from the repository root (or pass an absolute ROM path).

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <string>
#include <vector>

#include "core/emulator.hpp"
#include "core/mmu.hpp"
#include "core/sd.hpp"
#include "frontend/zip2fat.hpp"
#include "third_party/FatFs/ff.h"
#include "third_party/FatFs/yapfs.hpp"
#include "third_party/miniz/miniz.h"

namespace {

constexpr int kFrames = 120;

struct Expectation {
    const char *name;
    uint32_t hash;
};

// Reference hashes from the deterministic core build. If an intentional
// emulation change alters these, update the values after verifying the new
// output is correct.
const Expectation kExpected[] = {
    {"file.bin", 0x4d5d278d},
    {"file_gb.bin", 0x5bd8cf24},
};

uint32_t fnv1a(const uint8_t *data, size_t size) {
    uint32_t hash = 2166136261u;
    for (size_t i = 0; i < size; ++i) {
        hash ^= data[i];
        hash *= 16777619u;
    }
    return hash;
}

std::string baseName(const std::string &path) {
    const size_t slash = path.find_last_of("/\\");
    return slash == std::string::npos ? path : path.substr(slash + 1);
}

bool readFile(const char *path, std::vector<uint8_t> &out) {
    std::ifstream in(path, std::ios::binary);
    if (!in)
        return false;
    in.seekg(0, std::ios::end);
    const std::streamoff size = in.tellg();
    if (size <= 0)
        return false;
    in.seekg(0, std::ios::beg);
    out.resize(size_t(size));
    in.read(reinterpret_cast<char *>(out.data()), size);
    return bool(in);
}

uint32_t expectedHash(const std::string &name) {
    for (const auto &entry : kExpected)
        if (name == entry.name)
            return entry.hash;
    return 0;
}

int fail(const char *message) {
    std::fprintf(stderr, "FAIL: %s\n", message);
    return 1;
}

} // namespace

int main(int argc, char **argv) {
    const char *path = argc > 1 ? argv[1] : "assets/file.bin";
    std::vector<uint8_t> rom;
    if (!readFile(path, rom)) {
        std::fprintf(stderr, "could not read %s\n", path);
        return 2;
    }

    if (!emu_init())
        return fail("emu_init failed");

    if (!emu_load_rom(rom.data(), uint32_t(rom.size()))) {
        std::fprintf(stderr, "emu_load_rom failed for %s\n", path);
        return 1;
    }
    if (!emu_is_rom_loaded())
        return fail("ROM not reported as loaded");

    for (int i = 0; i < kFrames; ++i)
        emu_step_frame(1000.0 / 60.0);

    const uint16_t *fb = emu_framebuffer_ptr();
    const uint32_t width = emu_framebuffer_width();
    const uint32_t height = emu_framebuffer_height();
    if (!fb || width != 220 || height != 176)
        return fail("unexpected framebuffer geometry");

    uint32_t nonZero = 0;
    for (uint32_t i = 0; i < width * height; ++i) {
        if (fb[i])
            nonZero++;
    }

    const uint32_t hash =
        fnv1a(reinterpret_cast<const uint8_t *>(fb), size_t(width) * height * 2);
    const std::string name = baseName(path);
    std::printf("%s: %d frames, hash %08x, non-zero pixels %u\n",
                name.c_str(), kFrames, hash, nonZero);

    if (nonZero == 0)
        return fail("framebuffer is blank");

    const uint32_t expected = expectedHash(name);
    if (expected && hash != expected) {
        std::fprintf(stderr, "framebuffer hash mismatch for %s: expected %08x, got %08x\n",
                     name.c_str(), expected, hash);
        return 1;
    }

    // Audio reads must always deliver the requested frames.
    uint8_t audio[256];
    if (emu_audio_read(audio, sizeof(audio)) != sizeof(audio))
        return fail("emu_audio_read did not return the requested frame count");

    // A malformed ROM must be rejected without destroying the loaded one.
    const uint8_t junk[3] = {0x01, 0x02, 0x03};
    if (emu_load_rom(junk, sizeof(junk)))
        return fail("malformed ROM was accepted");
    if (!emu_is_rom_loaded())
        return fail("malformed ROM load destroyed the current ROM");

    // Reset keeps the ROM and storage alive.
    emu_reset();
    if (!emu_is_rom_loaded())
        return fail("reset unloaded the ROM");
    if (emu_get_eeprom_size() == 0)
        return fail("no EEPROM after reset");

    // Debug API: serial ring, EEPROM byte edits, CPU snapshot and memory peek.
    {
        emu_serial_clear();
        MMU::write8(0x4000800C, 3); // USART0 LCR = 8N1
        const char *msg = "Hello serial!\n";
        for (const char *p = msg; *p; ++p)
            MMU::write8(0x40008000, u8(*p)); // USART0 THR
        if (emu_serial_available() != std::strlen(msg))
            return fail("serial ring did not capture USART0 output");
        char readback[64] = {};
        const uint32_t n = emu_serial_read(reinterpret_cast<uint8_t *>(readback),
                                           sizeof(readback) - 1);
        if (n != std::strlen(msg) || std::strcmp(readback, msg) != 0)
            return fail("serial readback mismatch");
        if (emu_serial_available() != 0 || emu_serial_dropped() != 0)
            return fail("serial ring state after drain");
        emu_serial_clear();

        emu_clear_eeprom_dirty();
        if (!emu_eeprom_write_byte(42, 0xA5))
            return fail("emu_eeprom_write_byte(42) failed");
        if (emu_get_eeprom_ptr()[42] != 0xA5 || !emu_is_eeprom_dirty())
            return fail("EEPROM byte write / dirty flag");
        if (emu_eeprom_write_byte(emu_get_eeprom_size(), 0x00))
            return fail("out-of-range EEPROM write was accepted");

        emu_step_frame(1000.0 / 60.0);
        EmuDebugState dbg{};
        emu_debug_snapshot(&dbg);
        if (dbg.ticks == 0)
            return fail("CPU debug snapshot has no ticks");
        uint8_t mem[16] = {};
        if (emu_debug_read_region(0, 0, mem, sizeof(mem)) != sizeof(mem))
            return fail("flash debug peek failed");
        if (emu_debug_read_region(9, 0, mem, sizeof(mem)) != 0)
            return fail("invalid debug memory region was accepted");
    }

    // SD image builder round-trip: build a FAT image through the same path the
    // browser uses, then mount it without reformatting and read it back.
    {
        const uint32_t imageSize = 1024 * 1024;
        if (!SD::beginImage(imageSize))
            return fail("SD::beginImage failed");
        if (!SD::addDirectory("data"))
            return fail("SD::addDirectory failed");

        const std::string text = "hello SD card";
        const std::string utf8Name = "data/caf\xC3\xA9 \xE6\x97\xA5\xE6\x9C\xAC.txt";
        if (!SD::addFile("data/hello.txt", reinterpret_cast<const u8 *>(text.data()), u32(text.size())))
            return fail("SD::addFile(hello.txt) failed");
        if (!SD::addFile(utf8Name.c_str(), reinterpret_cast<const u8 *>(text.data()), u32(text.size())))
            return fail("SD::addFile(UTF-8 name) failed");
        if (!SD::addFile("root.bin", rom.data(), u32(rom.size())))
            return fail("SD::addFile(root.bin) failed");
        if (!SD::finishImage())
            return fail("SD::finishImage failed");

        // Debug SD listing/reading API on the installed image.
        {
            EmuSdEntry root[64];
            const uint32_t count = emu_sd_list("", root, 64);
            bool foundData = false, foundRootBin = false;
            for (uint32_t i = 0; i < count; ++i) {
                if (std::strcmp(root[i].name, "data") == 0 && root[i].is_dir)
                    foundData = true;
                if (std::strcmp(root[i].name, "root.bin") == 0 &&
                    root[i].size == rom.size())
                    foundRootBin = true;
            }
            if (!foundData || !foundRootBin)
                return fail("emu_sd_list(root) missed expected entries");

            EmuSdEntry sub[64];
            const uint32_t subCount = emu_sd_list("data", sub, 64);
            bool foundUtf8 = false;
            for (uint32_t i = 0; i < subCount; ++i)
                if (utf8Name.substr(5) == sub[i].name)
                    foundUtf8 = true;
            if (!foundUtf8)
                return fail("emu_sd_list(data) missed the UTF-8 name");

            char buffer[64] = {};
            if (emu_sd_read_file("data/hello.txt",
                                 reinterpret_cast<uint8_t *>(buffer),
                                 sizeof(buffer) - 1) != text.size() ||
                std::strcmp(buffer, text.c_str()) != 0)
                return fail("emu_sd_read_file(hello.txt) mismatch");
            if (emu_sd_read_file("../evil.bin",
                                 reinterpret_cast<uint8_t *>(buffer),
                                 sizeof(buffer)) != 0)
                return fail("emu_sd_read_file accepted path traversal");
        }

        std::vector<uint8_t> imageCopy(SD::image.get(), SD::image.get() + SD::length);
        if (!mountYAPFS(imageCopy))
            return fail("mountYAPFS failed on the built image");

        FIL file;
        if (f_open(&file, utf8Name.c_str(), FA_READ) != FR_OK)
            return fail("could not open the UTF-8 named file");
        char buffer[64] = {};
        UINT read = 0;
        if (f_read(&file, buffer, sizeof(buffer), &read) != FR_OK || read != text.size() ||
            std::memcmp(buffer, text.data(), text.size()) != 0)
            return fail("UTF-8 named file content mismatch");
        f_close(&file);

        if (f_open(&file, "root.bin", FA_READ) != FR_OK)
            return fail("could not open root.bin");
        std::vector<uint8_t> roundTrip(rom.size());
        if (f_read(&file, roundTrip.data(), UINT(roundTrip.size()), &read) != FR_OK ||
            read != roundTrip.size() || roundTrip != rom)
            return fail("root.bin content mismatch");
        f_close(&file);

        // Directory listing exposes the long names.
        DIR dir;
        FILINFO info;
        if (f_opendir(&dir, "data") != FR_OK)
            return fail("could not open the data directory");
        bool foundHello = false;
        bool foundUtf8 = false;
        while (f_readdir(&dir, &info) == FR_OK && info.fname[0]) {
            if (std::strcmp(info.fname, "hello.txt") == 0)
                foundHello = true;
            if (utf8Name.substr(5) == info.fname)
                foundUtf8 = true;
        }
        f_closedir(&dir);
        if (!foundHello || !foundUtf8)
            return fail("long file names missing from the directory listing");

        unmountYAPFS();
    }

    // Archive support: a ZIP holding a ROM, data files and junk entries is
    // converted into an SD image (ZIP only; no external library).
    {
        mz_zip_archive writer{};
        if (!mz_zip_writer_init_heap(&writer, 0, 0))
            return fail("could not create the test archive");

        const std::string text = "hello from the archive";
        const char child[] = "nested";
        if (!mz_zip_writer_add_mem(&writer, "game.bin", rom.data(), rom.size(), MZ_BEST_SPEED) ||
            !mz_zip_writer_add_mem(&writer, "data/hello.txt", text.data(), text.size(), MZ_BEST_SPEED) ||
            !mz_zip_writer_add_mem(&writer, "data/sub/", nullptr, 0, MZ_NO_COMPRESSION) ||
            !mz_zip_writer_add_mem(&writer, "data/sub/child.bin", child, sizeof(child), MZ_BEST_SPEED) ||
            !mz_zip_writer_add_mem(&writer, "__MACOSX/._game.bin", "x", 1, MZ_NO_COMPRESSION) ||
            !mz_zip_writer_add_mem(&writer, "../evil.bin", "y", 1, MZ_NO_COMPRESSION))
            return fail("could not fill the test archive");

        void *archiveData = nullptr;
        size_t archiveSize = 0;
        if (!mz_zip_writer_finalize_heap_archive(&writer, &archiveData, &archiveSize) || !archiveData)
            return fail("could not finish the test archive");
        mz_zip_writer_end(&writer);

        const char *archivePath = "core_test_archive.zip";
        {
            std::ofstream out(archivePath, std::ios::binary);
            out.write(static_cast<const char *>(archiveData), std::streamsize(archiveSize));
        }
        mz_free(archiveData);

        const bool converted = convertFile(archivePath);
        std::remove(archivePath);
        if (!converted)
            return fail("convertFile did not load the ROM from the archive");

        std::vector<uint8_t> imageCopy(SD::image.get(), SD::image.get() + SD::length);
        if (!mountYAPFS(imageCopy))
            return fail("could not mount the archive SD image");

        FIL file;
        if (f_open(&file, "data/hello.txt", FA_READ) != FR_OK)
            return fail("archive data/hello.txt missing");
        char buffer[64] = {};
        UINT read = 0;
        if (f_read(&file, buffer, sizeof(buffer), &read) != FR_OK || read != text.size() ||
            std::memcmp(buffer, text.data(), text.size()) != 0)
            return fail("archive data/hello.txt content mismatch");
        f_close(&file);

        FILINFO info;
        if (f_stat("data/sub", &info) != FR_OK || !(info.fattrib & AM_DIR))
            return fail("archive directory entry missing");
        if (f_stat("__MACOSX", &info) == FR_OK)
            return fail("archive junk entry was written");
        if (f_stat("evil.bin", &info) == FR_OK)
            return fail("archive path traversal entry was written");

        unmountYAPFS();
    }

    std::printf("PASS\n");
    return 0;
}
