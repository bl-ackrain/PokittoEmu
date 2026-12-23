#pragma once

#include "core/types.hpp"
#include "core/mmu.hpp"

namespace SPI {

    extern MMU::Layout spi0Layout, spi1Layout;

    void init();
    void spi0In( u32, bool clear=false );
    void spi1In( u32 );

    using Listener = void (*)( u32 v );

    void spi0Out( Listener );
    void spi1Out( Listener );
}

