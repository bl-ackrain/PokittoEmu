/*-----------------------------------------------------------------------*/
/* Low level disk I/O module for the in-memory SD card image              */
/*-----------------------------------------------------------------------*/

#include <cstring>
#include <ctime>
#include <vector>

#include "ff.h"
#include "diskio.h"
#include "yapfs.hpp"

namespace {

// Image currently presented to FatFs as the SD card. FatFs reaches it through
// the disk_* functions below.
std::vector<uint8_t> *storage = nullptr;
FATFS fs;

constexpr DWORD kSectorSize = 512;

} // namespace

extern "C" {

DSTATUS disk_status(BYTE pdrv) {
    (void)pdrv;
    return 0;
}

DSTATUS disk_initialize(BYTE pdrv) {
    (void)pdrv;
    return 0;
}

DRESULT disk_read(BYTE pdrv, BYTE *buff, LBA_t sector, UINT count) {
    (void)pdrv;
    if (!storage)
        return RES_NOTRDY;

    const size_t offset = size_t(sector) * kSectorSize;
    const size_t length = size_t(count) * kSectorSize;
    if (offset > storage->size() || length > storage->size() - offset)
        return RES_PARERR;

    std::memcpy(buff, storage->data() + offset, length);
    return RES_OK;
}

DRESULT disk_write(BYTE pdrv, const BYTE *buff, LBA_t sector, UINT count) {
    (void)pdrv;
    if (!storage)
        return RES_NOTRDY;

    const size_t offset = size_t(sector) * kSectorSize;
    const size_t length = size_t(count) * kSectorSize;
    if (offset > storage->size() || length > storage->size() - offset)
        return RES_PARERR;

    std::memcpy(storage->data() + offset, buff, length);
    return RES_OK;
}

DRESULT disk_ioctl(BYTE pdrv, BYTE cmd, void *buff) {
    (void)pdrv;
    switch (cmd) {
    case CTRL_SYNC:
        return RES_OK;
    case GET_SECTOR_COUNT:
        if (!storage)
            return RES_ERROR;
        *static_cast<LBA_t *>(buff) = LBA_t(storage->size() / kSectorSize);
        return RES_OK;
    case GET_SECTOR_SIZE:
        *static_cast<WORD *>(buff) = WORD(kSectorSize);
        return RES_OK;
    case GET_BLOCK_SIZE:
        *static_cast<DWORD *>(buff) = 1;
        return RES_OK;
    default:
        return RES_PARERR;
    }
}

DWORD get_fattime(void) {
    const std::time_t now = std::time(nullptr);
    const std::tm *tm = std::localtime(&now);
    if (!tm || tm->tm_year < 80)
        return 0;
    return DWORD(((tm->tm_year - 80) << 25) | ((tm->tm_mon + 1) << 21) |
                 (tm->tm_mday << 16) | (tm->tm_hour << 11) |
                 (tm->tm_min << 5) | (tm->tm_sec >> 1));
}

} // extern "C"

bool mountYAPFS(std::vector<uint8_t> &image) {
    if (image.empty())
        return false;
    storage = &image;
    return f_mount(&fs, "", 0) == FR_OK;
}

bool initYAPFS(std::vector<uint8_t> &image) {
    if (!mountYAPFS(image))
        return false;

    // f_mkfs needs a work buffer of at least one sector (FF_MAX_SS).
    static BYTE work[FF_MAX_SS * 2];
    MKFS_PARM parm{};
    parm.fmt = FM_FAT | FM_FAT32; // pick the FAT type from the volume size
    parm.n_fat = 1;
    parm.au_size = 0; // automatic cluster size

    return f_mkfs("", &parm, work, sizeof(work)) == FR_OK;
}

void unmountYAPFS() {
    f_mount(nullptr, "", 0);
    storage = nullptr;
}
