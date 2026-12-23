cmake_minimum_required(VERSION 3.20)
project(PokittoEmu LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Native-only optional features
option(POKITTO_ENABLE_GDB "Enable GDB remote debugging stub (native)" ON)
option(POKITTO_ENABLE_PEX "Enable PEX TCP server (native)" ON)
option(POKITTO_ENABLE_PROF "Enable profiler (native)" ON)
option(POKITTO_ENABLE_VERIFY "Enable verifier (Linux native only)" ON)
option(POKITTO_ENABLE_LIBARCHIVE "Enable archive (.zip/.pop) extraction via libarchive (native)" ON)
option(POKITTO_WASM_SIMD "Enable WebAssembly 128-bit SIMD (-msimd128)" OFF)

if(POKITTO_ENABLE_GDB)
    set(POKITTO_DEFS ${POKITTO_DEFS} POKITTO_ENABLE_GDB)
endif()
if(POKITTO_ENABLE_PEX)
    set(POKITTO_DEFS ${POKITTO_DEFS} POKITTO_ENABLE_PEX)
endif()
if(POKITTO_ENABLE_PROF)
    set(POKITTO_DEFS ${POKITTO_DEFS} POKITTO_ENABLE_PROF)
endif()
if(POKITTO_ENABLE_VERIFY)
    set(POKITTO_DEFS ${POKITTO_DEFS} POKITTO_ENABLE_VERIFY)
endif()
if(POKITTO_ENABLE_LIBARCHIVE)
    set(POKITTO_DEFS ${POKITTO_DEFS} POKITTO_ENABLE_LIBARCHIVE)
endif()

# ---------------------------------------------------------------------------
# Platform-independent emulator core (no SDL2 dependency)
# ---------------------------------------------------------------------------
add_library(pokitto_core STATIC
    src/adc.cpp
    src/cpu.cpp
    src/gpio.cpp
    src/iap.cpp
    src/iocon.cpp
    src/loadBin.cpp
    src/loadEeprom.cpp
    src/mmu.cpp
    src/rtc.cpp
    src/screen.cpp
    src/sct.cpp
    src/sd.cpp
    src/spi.cpp
    src/stubs.cpp
    src/sys.cpp
    src/thumb2.cpp
    src/timers.cpp
    src/usart.cpp
    src/ChaN/ccsbcs.cpp
    src/ChaN/diskio.cpp
    src/ChaN/ff.cpp
)

target_include_directories(pokitto_core PUBLIC
    ${CMAKE_CURRENT_SOURCE_DIR}/src
)

if(NOT EMSCRIPTEN)
    target_compile_definitions(pokitto_core PUBLIC ${POKITTO_DEFS})
endif()

if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(pokitto_core PRIVATE -Wno-comment)
endif()

# ---------------------------------------------------------------------------
# WebAssembly target (primary target — pure core, zero SDL2)
# ---------------------------------------------------------------------------
if(EMSCRIPTEN)
    add_executable(PokittoEmu
        src/wasm/exports.cpp
    )

    target_link_libraries(PokittoEmu PRIVATE pokitto_core)

    set_target_properties(PokittoEmu PROPERTIES
        OUTPUT_NAME "PokittoEmu"
        SUFFIX ".js"
    )

    target_link_options(PokittoEmu PRIVATE
        -sMODULARIZE=1
        -sEXPORT_ES6=1
        -sENVIRONMENT=web
        -sALLOW_MEMORY_GROWTH=1
        "-sEXPORTED_FUNCTIONS=['_emu_alloc','_emu_free']"
        "-sEXPORTED_RUNTIME_METHODS=['ccall','cwrap']"
    )

    if(POKITTO_WASM_SIMD)
        target_compile_options(pokitto_core PRIVATE -msimd128)
        target_compile_options(PokittoEmu PRIVATE -msimd128)
        target_link_options(PokittoEmu PRIVATE -msimd128)
    endif()

# ---------------------------------------------------------------------------
# Native desktop target (SDL2 frontend)
# ---------------------------------------------------------------------------
else()
    find_package(Threads REQUIRED)
    find_package(PkgConfig QUIET)

    find_package(SDL2 QUIET)
    if(PkgConfig_FOUND AND NOT TARGET SDL2::SDL2)
        pkg_check_modules(SDL2_PC IMPORTED_TARGET sdl2)
    endif()

    find_package(SDL2_image QUIET)
    if(PkgConfig_FOUND AND NOT TARGET SDL2_image::SDL2_image)
        pkg_check_modules(SDL2_IMAGE_PC IMPORTED_TARGET SDL2_image)
    endif()

    if(POKITTO_ENABLE_GDB OR POKITTO_ENABLE_PEX)
        find_package(SDL2_net QUIET)
        if(PkgConfig_FOUND AND NOT TARGET SDL2_net::SDL2_net)
            pkg_check_modules(SDL2_NET_PC IMPORTED_TARGET SDL2_net)
        endif()
    endif()

    if(NOT TARGET SDL2::SDL2 AND NOT TARGET PkgConfig::SDL2_PC AND NOT SDL2_FOUND)
        message(FATAL_ERROR "SDL2 not found")
    endif()
    if(NOT TARGET SDL2_image::SDL2_image AND NOT TARGET PkgConfig::SDL2_IMAGE_PC AND NOT SDL2_image_FOUND)
        message(FATAL_ERROR "SDL2_image not found")
    endif()
    if((POKITTO_ENABLE_GDB OR POKITTO_ENABLE_PEX)
       AND NOT TARGET SDL2_net::SDL2_net AND NOT TARGET PkgConfig::SDL2_NET_PC AND NOT SDL2_net_FOUND)
        message(FATAL_ERROR "SDL2_net not found")
    endif()

    # Note: src/audio.cpp still includes SDL2 until Phase 2 decouples audio.
    set(NATIVE_SOURCES
        src/audio.cpp
        src/main.cpp
        src/scale2x.cpp
        src/sdl.cpp
    )

    if(POKITTO_ENABLE_GDB)
        list(APPEND NATIVE_SOURCES src/gdb.cpp)
    endif()
    if(POKITTO_ENABLE_PEX)
        list(APPEND NATIVE_SOURCES src/pex.cpp)
    endif()
    if(POKITTO_ENABLE_PROF)
        list(APPEND NATIVE_SOURCES src/prof.cpp)
    endif()
    if(POKITTO_ENABLE_VERIFY)
        list(APPEND NATIVE_SOURCES src/verify.cpp)
    endif()

    if(POKITTO_ENABLE_LIBARCHIVE)
        find_package(LibArchive REQUIRED)
        list(APPEND NATIVE_SOURCES src/zip2fat.cpp)
    endif()

    add_executable(PokittoEmu ${NATIVE_SOURCES})
    target_link_libraries(PokittoEmu PRIVATE
        pokitto_core
        Threads::Threads
    )

    if(TARGET SDL2::SDL2)
        target_link_libraries(PokittoEmu PRIVATE SDL2::SDL2)
    elseif(TARGET PkgConfig::SDL2_PC)
        target_link_libraries(PokittoEmu PRIVATE PkgConfig::SDL2_PC)
    else()
        target_include_directories(PokittoEmu PRIVATE ${SDL2_INCLUDE_DIRS})
        target_link_libraries(PokittoEmu PRIVATE ${SDL2_LIBRARIES})
    endif()

    if(TARGET SDL2::SDL2main)
        target_link_libraries(PokittoEmu PRIVATE SDL2::SDL2main)
    endif()

    if(TARGET SDL2_image::SDL2_image)
        target_link_libraries(PokittoEmu PRIVATE SDL2_image::SDL2_image)
    elseif(TARGET PkgConfig::SDL2_IMAGE_PC)
        target_link_libraries(PokittoEmu PRIVATE PkgConfig::SDL2_IMAGE_PC)
    else()
        target_include_directories(PokittoEmu PRIVATE ${SDL2_IMAGE_INCLUDE_DIRS})
        target_link_libraries(PokittoEmu PRIVATE ${SDL2_IMAGE_LIBRARIES})
    endif()

    if(POKITTO_ENABLE_GDB OR POKITTO_ENABLE_PEX)
        if(TARGET SDL2_net::SDL2_net)
            target_link_libraries(PokittoEmu PRIVATE SDL2_net::SDL2_net)
        elseif(TARGET PkgConfig::SDL2_NET_PC)
            target_link_libraries(PokittoEmu PRIVATE PkgConfig::SDL2_NET_PC)
        else()
            target_include_directories(PokittoEmu PRIVATE ${SDL2_NET_INCLUDE_DIRS})
            target_link_libraries(PokittoEmu PRIVATE ${SDL2_NET_LIBRARIES})
        endif()
    endif()

    if(POKITTO_ENABLE_LIBARCHIVE)
        target_link_libraries(PokittoEmu PRIVATE LibArchive::LibArchive)
    endif()

    if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
        target_compile_options(PokittoEmu PRIVATE -Wno-comment)
    endif()
endif()
