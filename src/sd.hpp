#pragma once

#include "types.hpp"
#include <fstream>
#include <memory>
#include <vector>
#include <iostream>

namespace SD {
    extern u32 length;
    extern std::unique_ptr<u8[]> image;
    bool init( const std::string &fileName, const std::string &outputFileName );
    void flush();
    bool loadImage( const u8* data, u32 size );
    void write( u32 v );
    extern bool enabled;
}
