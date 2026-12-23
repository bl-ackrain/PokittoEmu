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
option(POKITTO_WASM_LTO "Enable link-time optimization for WebAssembly (-flto)" ON)

if(NOT CMAKE_SYSTEM_NAME STREQUAL "Linux")
    set(POKITTO_ENABLE_VERIFY OFF)
endif()

if(EMSCRIPTEN)
    set(POKITTO_ENABLE_GDB OFF)
    set(POKITTO_ENABLE_PEX OFF)
    set(POKITTO_ENABLE_PROF OFF)
    set(POKITTO_ENABLE_VERIFY OFF)
    set(POKITTO_ENABLE_LIBARCHIVE OFF)
endif()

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
    src/audio.cpp
    src/cpu.cpp
    src/emulator.cpp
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
    src/sd_builder.cpp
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
        "-sEXPORTED_FUNCTIONS=['_emu_alloc','_emu_free','_emu_init','_emu_reset','_emu_step_frame','_emu_set_paused','_emu_is_paused','_emu_load_rom','_emu_is_rom_loaded','_emu_set_button','_emu_set_axis','_emu_framebuffer_ptr','_emu_framebuffer_width','_emu_framebuffer_height','_emu_is_frame_dirty','_emu_clear_frame_dirty','_emu_framebuffer_to_rgba','_emu_audio_init','_emu_audio_read','_emu_audio_reset','_emu_audio_sample_rate','_emu_get_eeprom_ptr','_emu_get_eeprom_size','_emu_is_eeprom_dirty','_emu_clear_eeprom_dirty','_emu_load_sd_image','_emu_get_sd_image_ptr','_emu_get_sd_image_size','_emu_is_sd_dirty','_emu_clear_sd_dirty','_emu_sd_begin_image','_emu_sd_add_directory','_emu_sd_add_file','_emu_sd_finish_image','_emu_sd_abort_image']"
        "-sEXPORTED_RUNTIME_METHODS=['ccall','cwrap','HEAPU8','HEAPU16','HEAPU32','HEAP32']"
    )

    add_custom_command(TARGET PokittoEmu POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E make_directory "${CMAKE_SOURCE_DIR}/web/wasm"
        COMMAND ${CMAKE_COMMAND} -E copy_if_different
            "${CMAKE_CURRENT_BINARY_DIR}/PokittoEmu.js"
            "${CMAKE_SOURCE_DIR}/web/wasm/PokittoEmu.js"
        COMMAND ${CMAKE_COMMAND} -E copy_if_different
            "${CMAKE_CURRENT_BINARY_DIR}/PokittoEmu.wasm"
            "${CMAKE_SOURCE_DIR}/web/wasm/PokittoEmu.wasm"
        COMMAND ${CMAKE_COMMAND} -E make_directory "${CMAKE_SOURCE_DIR}/web/assets"
        COMMAND ${CMAKE_COMMAND} -E copy_if_different
            "${CMAKE_SOURCE_DIR}/assets/file.bin"
            "${CMAKE_SOURCE_DIR}/web/assets/file.bin"
        COMMENT "Copying WASM artifacts and demo asset to web/"
    )

    if(POKITTO_WASM_SIMD)
        target_compile_options(pokitto_core PRIVATE -msimd128)
        target_compile_options(PokittoEmu PRIVATE -msimd128)
        target_link_options(PokittoEmu PRIVATE -msimd128)
    endif()

    if(POKITTO_WASM_LTO)
        target_compile_options(pokitto_core PRIVATE -flto)
        target_compile_options(PokittoEmu PRIVATE -flto)
        target_link_options(PokittoEmu PRIVATE -flto)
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

    set(NATIVE_SOURCES
        src/audio_sdl.cpp
        src/main.cpp
        src/scale2x.cpp
        src/sdl.cpp
    )

    # Native-only services (debugger, profiler, verifier, archive support) are
    # shared by the desktop frontend and the headless core test. The core
    # references some of them directly, so they are kept in one object library
    # that both executables link.
    set(NATIVE_SERVICES)
    if(POKITTO_ENABLE_GDB)
        list(APPEND NATIVE_SERVICES src/gdb.cpp)
    endif()
    if(POKITTO_ENABLE_PEX)
        list(APPEND NATIVE_SERVICES src/pex.cpp)
    endif()
    if(POKITTO_ENABLE_PROF)
        list(APPEND NATIVE_SERVICES src/prof.cpp)
    endif()
    if(POKITTO_ENABLE_VERIFY)
        list(APPEND NATIVE_SERVICES src/verify.cpp)
    endif()

    if(POKITTO_ENABLE_LIBARCHIVE)
        find_package(LibArchive REQUIRED)
        list(APPEND NATIVE_SERVICES src/zip2fat.cpp)
    endif()

    if(NATIVE_SERVICES)
        add_library(pokitto_native_services OBJECT ${NATIVE_SERVICES})
        target_link_libraries(pokitto_native_services PUBLIC pokitto_core)
        if(POKITTO_ENABLE_LIBARCHIVE)
            target_link_libraries(pokitto_native_services PUBLIC LibArchive::LibArchive)
        endif()
    endif()

    add_executable(PokittoEmu ${NATIVE_SOURCES})
    target_link_libraries(PokittoEmu PRIVATE
        pokitto_core
        Threads::Threads
    )
    if(TARGET pokitto_native_services)
        target_link_libraries(PokittoEmu PRIVATE pokitto_native_services)
    endif()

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
            target_link_libraries(pokitto_native_services PUBLIC SDL2_net::SDL2_net)
        elseif(TARGET PkgConfig::SDL2_NET_PC)
            target_link_libraries(pokitto_native_services PUBLIC PkgConfig::SDL2_NET_PC)
        else()
            target_include_directories(pokitto_native_services PUBLIC ${SDL2_NET_INCLUDE_DIRS})
            target_link_libraries(pokitto_native_services PUBLIC ${SDL2_NET_LIBRARIES})
        endif()
    endif()

    if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
        target_compile_options(PokittoEmu PRIVATE -Wno-comment)
    endif()

    # -----------------------------------------------------------------------
    # Headless core regression test (console only, no SDL dependency)
    # -----------------------------------------------------------------------
    enable_testing()
    add_executable(pokitto_core_test tests/core_test.cpp)
    target_link_libraries(pokitto_core_test PRIVATE pokitto_core)
    if(TARGET pokitto_native_services)
        target_link_libraries(pokitto_core_test PRIVATE pokitto_native_services)
    endif()
    add_test(NAME pokitto_core_test
        COMMAND pokitto_core_test ${CMAKE_SOURCE_DIR}/assets/file.bin
    )
    add_test(NAME pokitto_core_test_gb
        COMMAND pokitto_core_test ${CMAKE_SOURCE_DIR}/assets/file_gb.bin
    )
endif()
