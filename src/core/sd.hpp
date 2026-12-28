#pragma once

#include "core/types.hpp"
#include <fstream>
#include <memory>
#include <vector>
#include <iostream>

#include <string>

namespace SD {
    extern u32 length;
    extern std::unique_ptr<u8[]> image;
    bool init( const std::string &fileName, const std::string &outputFileName );
    void flush();
    bool loadImage( const u8* data, u32 size );
    void write( u32 v );
    // Reset the card protocol state machine (keeps the current image).
    void reset();
    bool isDirty();
    void clearDirty();
    extern bool enabled;

    // Build a FatFs image in memory from extracted archive entries.
    bool beginImage( u32 size );
    bool addDirectory( const char* path );
    bool addFile( const char* path, const u8* data, u32 size );
    bool finishImage();
    void abortImage();
    // True while a transactional SD image build owns FatFs.
    bool isBuilding();
}
