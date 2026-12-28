#pragma once

#include "core/mmu.hpp"

namespace USART {

    void init();
    void update();
    extern MMU::Layout usart0Layout;

    // Debug serial tape backed by a bounded ring buffer.
    uint32_t serialAvailable(void);
    uint32_t serialRead(uint8_t* out, uint32_t capacity);
    void serialClear(void);
    uint32_t serialDropped(void);

    using Listener = void (*)( u32 v );

}
