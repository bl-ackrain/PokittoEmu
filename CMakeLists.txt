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
option(POKITTO_WASM_SIMD "Enable WebAssembly 128-bit SIMD (-msimd128)" OFF)
option(POKITTO_WASM_LTO "Enable link-time optimization for WebAssembly (-flto)" ON)
option(POKITTO_ENABLE_MENU "Enable the ImGui menu bar in the native frontend" ON)
option(POKITTO_STATIC "Statically link the native frontend (no SDL2/runtime DLLs on Windows)" OFF)
option(POKITTO_WIN_CONSOLE "Keep the console window on Windows (otherwise the GUI subsystem is used)" OFF)

if(NOT CMAKE_SYSTEM_NAME STREQUAL "Linux")
    set(POKITTO_ENABLE_VERIFY OFF)
endif()

if(EMSCRIPTEN)
    set(POKITTO_ENABLE_GDB OFF)
    set(POKITTO_ENABLE_PEX OFF)
    set(POKITTO_ENABLE_PROF OFF)
    set(POKITTO_ENABLE_VERIFY OFF)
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

# ---------------------------------------------------------------------------
# Platform-independent emulator core (no SDL2 dependency)
# ---------------------------------------------------------------------------
add_library(pokitto_core STATIC
    src/core/adc.cpp
    src/core/audio.cpp
    src/core/cpu.cpp
    src/core/debug.cpp
    src/core/emulator.cpp
    src/core/gpio.cpp
    src/core/iap.cpp
    src/core/iocon.cpp
    src/core/loadBin.cpp
    src/core/loadEeprom.cpp
    src/core/mmu.cpp
    src/core/rtc.cpp
    src/core/screen.cpp
    src/core/sct.cpp
    src/core/sd.cpp
    src/core/sd_builder.cpp
    src/core/spi.cpp
    src/core/stubs.cpp
    src/core/sys.cpp
    src/core/thumb2.cpp
    src/core/timers.cpp
    src/core/usart.cpp
    src/third_party/FatFs/diskio.cpp
    src/third_party/FatFs/ff.c
    src/third_party/FatFs/ffunicode.c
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
        "-sEXPORTED_FUNCTIONS=['_emu_alloc','_emu_free','_emu_init','_emu_reset','_emu_step_frame','_emu_set_paused','_emu_is_paused','_emu_load_rom','_emu_is_rom_loaded','_emu_set_button','_emu_set_axis','_emu_framebuffer_ptr','_emu_framebuffer_width','_emu_framebuffer_height','_emu_is_frame_dirty','_emu_clear_frame_dirty','_emu_framebuffer_to_rgba','_emu_audio_init','_emu_audio_read','_emu_audio_reset','_emu_audio_sample_rate','_emu_get_eeprom_ptr','_emu_get_eeprom_size','_emu_is_eeprom_dirty','_emu_clear_eeprom_dirty','_emu_load_sd_image','_emu_get_sd_image_ptr','_emu_get_sd_image_size','_emu_is_sd_dirty','_emu_clear_sd_dirty','_emu_sd_begin_image','_emu_sd_add_directory','_emu_sd_add_file','_emu_sd_finish_image','_emu_sd_abort_image','_emu_serial_available','_emu_serial_read','_emu_serial_clear','_emu_serial_dropped','_emu_eeprom_write_byte','_emu_sd_list','_emu_sd_read_file','_emu_debug_snapshot','_emu_debug_read_region']"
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
        COMMAND ${CMAKE_COMMAND} -E copy_if_different
            "${CMAKE_SOURCE_DIR}/assets/icon.png"
            "${CMAKE_SOURCE_DIR}/web/assets/icon.png"
        COMMENT "Copying WASM artifacts and web assets"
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

    if(POKITTO_ENABLE_GDB OR POKITTO_ENABLE_PEX)
        find_package(SDL2_net QUIET)
        if(PkgConfig_FOUND AND NOT TARGET SDL2_net::SDL2_net)
            pkg_check_modules(SDL2_NET_PC IMPORTED_TARGET SDL2_net)
        endif()
    endif()

    if(NOT TARGET SDL2::SDL2 AND NOT TARGET PkgConfig::SDL2_PC AND NOT SDL2_FOUND)
        message(FATAL_ERROR "SDL2 not found")
    endif()
    if((POKITTO_ENABLE_GDB OR POKITTO_ENABLE_PEX)
       AND NOT TARGET SDL2_net::SDL2_net AND NOT TARGET PkgConfig::SDL2_NET_PC AND NOT SDL2_net_FOUND)
        message(FATAL_ERROR "SDL2_net not found")
    endif()

    set(NATIVE_SOURCES
        src/frontend/audio_sdl.cpp
        src/frontend/main.cpp
        src/frontend/scale2x.cpp
        src/frontend/screenshot.cpp
        src/frontend/sdl.cpp
    )

    if(WIN32)
        # Embed assets/icon.ico into the executable.
        enable_language(RC)
        configure_file(
            ${CMAKE_CURRENT_SOURCE_DIR}/src/frontend/PokittoEmu.rc.in
            ${CMAKE_CURRENT_BINARY_DIR}/PokittoEmu.rc
            @ONLY
        )
        list(APPEND NATIVE_SOURCES ${CMAKE_CURRENT_BINARY_DIR}/PokittoEmu.rc)
    endif()

    if(POKITTO_ENABLE_MENU)
        list(APPEND NATIVE_SOURCES
            src/frontend/debug_windows.cpp
            src/frontend/menu.cpp
            src/third_party/imgui/imgui.cpp
            src/third_party/imgui/imgui_draw.cpp
            src/third_party/imgui/imgui_tables.cpp
            src/third_party/imgui/imgui_widgets.cpp
            src/third_party/imgui/backends/imgui_impl_sdl2.cpp
            src/third_party/imgui/backends/imgui_impl_sdlrenderer2.cpp
        )
    endif()

    # Native-only services (debugger, profiler, verifier, archive support) are
    # shared by the desktop frontend and the headless core test. The core
    # references some of them directly, so they are kept in one object library
    # that both executables link.
    set(NATIVE_SERVICES)
    if(POKITTO_ENABLE_GDB)
        list(APPEND NATIVE_SERVICES src/frontend/gdb.cpp)
    endif()
    if(POKITTO_ENABLE_PEX)
        list(APPEND NATIVE_SERVICES src/frontend/pex.cpp)
    endif()
    if(POKITTO_ENABLE_PROF)
        list(APPEND NATIVE_SERVICES src/frontend/prof.cpp)
    endif()
    if(POKITTO_ENABLE_VERIFY)
        list(APPEND NATIVE_SERVICES src/frontend/verify.cpp)
    endif()

    if(NATIVE_SERVICES)
        add_library(pokitto_native_services OBJECT ${NATIVE_SERVICES})
        target_link_libraries(pokitto_native_services PUBLIC pokitto_core)
    endif()

    # Archive support (.zip/.pop extraction into an SD image) via vendored
    # miniz; part of the native frontend, not the WASM core.
    add_library(pokitto_archive STATIC
        src/third_party/miniz/miniz.c
        src/frontend/zip2fat.cpp
    )
    target_link_libraries(pokitto_archive PUBLIC pokitto_core)

    add_executable(PokittoEmu ${NATIVE_SOURCES})
    target_link_libraries(PokittoEmu PRIVATE
        pokitto_core
        Threads::Threads
    )
    if(TARGET pokitto_native_services)
        target_link_libraries(PokittoEmu PRIVATE pokitto_native_services)
    endif()
    target_link_libraries(PokittoEmu PRIVATE pokitto_archive)

    if(POKITTO_ENABLE_MENU)
        target_compile_definitions(PokittoEmu PRIVATE POKITTO_ENABLE_MENU)
        target_include_directories(PokittoEmu PRIVATE
            ${CMAKE_CURRENT_SOURCE_DIR}/src/third_party/imgui
            ${CMAKE_CURRENT_SOURCE_DIR}/src/third_party/imgui/backends
            ${CMAKE_CURRENT_SOURCE_DIR}/src/third_party/portable-file-dialogs
        )
        if(WIN32)
            # COM/Win32 libraries used by portable-file-dialogs.
            target_link_libraries(PokittoEmu PRIVATE
                comdlg32 ole32 shell32 userenv uuid oleaut32)
        endif()
    endif()

    if(POKITTO_STATIC)
        # Fully static link: the executable only depends on Windows system DLLs.
        #
        # pkg-config's static link line is used because it resolves SDL2's (and
        # sdl2-compat/SDL3's) transitive dependencies. Imported CMake targets
        # such as SDL2::SDL2main may still point at the shared SDL2 library,
        # which would silently reintroduce SDL2.dll.
        if(PkgConfig_FOUND)
            pkg_check_modules(SDL2_STATIC QUIET sdl2)
            if(POKITTO_ENABLE_GDB OR POKITTO_ENABLE_PEX)
                pkg_check_modules(SDL2_NET_STATIC QUIET SDL2_net)
            endif()
        endif()

        if(NOT SDL2_STATIC_FOUND)
            message(FATAL_ERROR
                "POKITTO_STATIC requires a pkg-config module 'sdl2' with static libraries "
                "(install pkgconf and the SDL2 development package)")
        endif()

        message(STATUS "POKITTO_STATIC: linking SDL2 statically via pkg-config")
        target_include_directories(PokittoEmu PRIVATE ${SDL2_STATIC_INCLUDE_DIRS})
        target_link_directories(PokittoEmu PRIVATE ${SDL2_STATIC_STATIC_LIBRARY_DIRS})
        target_link_libraries(PokittoEmu PRIVATE ${SDL2_STATIC_STATIC_LIBRARIES})

        if(POKITTO_ENABLE_GDB OR POKITTO_ENABLE_PEX)
            if(NOT SDL2_NET_STATIC_FOUND)
                message(FATAL_ERROR
                    "POKITTO_STATIC requires a pkg-config module 'SDL2_net' with static libraries")
            endif()
            target_include_directories(pokitto_native_services PUBLIC ${SDL2_NET_STATIC_INCLUDE_DIRS})
            target_link_directories(pokitto_native_services PUBLIC ${SDL2_NET_STATIC_STATIC_LIBRARY_DIRS})
            target_link_libraries(pokitto_native_services PUBLIC ${SDL2_NET_STATIC_STATIC_LIBRARIES})
        endif()
    else()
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
    endif()

    if(POKITTO_STATIC)
        # (SDL2main and its dependencies come from the static pkg-config line.)
    endif()

    if(WIN32 AND CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
        if(POKITTO_WIN_CONSOLE)
            target_link_options(PokittoEmu PRIVATE -mconsole)
        else()
            # GUI subsystem: no separate console window pops up.
            target_link_options(PokittoEmu PRIVATE -mwindows)
        endif()
        if(POKITTO_STATIC)
            target_link_options(PokittoEmu PRIVATE -static -static-libgcc -static-libstdc++)
        else()
            target_link_options(PokittoEmu PRIVATE -static-libgcc -static-libstdc++)
        endif()
    endif()

    if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
        target_compile_options(PokittoEmu PRIVATE -Wno-comment)
    endif()

    # -----------------------------------------------------------------------
    # Headless core regression test (console only, no SDL dependency)
    # -----------------------------------------------------------------------
    enable_testing()
    add_executable(pokitto_core_test tests/core_test.cpp tests/core_test_stubs.cpp)
    target_link_libraries(pokitto_core_test PRIVATE pokitto_core pokitto_archive)
    add_test(NAME pokitto_core_test
        COMMAND pokitto_core_test ${CMAKE_SOURCE_DIR}/assets/file.bin
    )
    add_test(NAME pokitto_core_test_gb
        COMMAND pokitto_core_test ${CMAKE_SOURCE_DIR}/assets/file_gb.bin
    )
endif()

