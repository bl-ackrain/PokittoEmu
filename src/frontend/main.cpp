#include <exception>
#include <string>
#include <regex>
#include <iostream>
#include <fstream>
#include <cstdio>
#include <chrono>

#ifdef _WIN32
#include <windows.h>
#endif

#include "core/cpu.hpp"
#include "core/sys.hpp"
#include "core/timers.hpp"
#include "core/gpio.hpp"
#include "core/screen.hpp"
#include "core/spi.hpp"
#include "core/sd.hpp"
#include "core/sct.hpp"
#include "frontend/initerror.hpp"
#include "core/state.hpp"
#include "frontend/pex.hpp"
#include "core/audio.hpp"
#include "frontend/audio_sdl.hpp"
#include "core/loadBin.hpp"
#include "frontend/verify.hpp"
#include "frontend/prof.hpp"
#include "frontend/zip2fat.hpp"
#include "frontend/gdb.hpp"

#include "frontend/app.hpp"
#include "frontend/screenshot.hpp"
#include "frontend/sdl.hpp"
#ifdef POKITTO_ENABLE_MENU
#include "frontend/debug_windows.hpp"
#endif

volatile bool hasQuit = false;
std::string eepromPath;
// Empty until a ROM is given on the command line or loaded from the menu.
std::string srcPath;
std::string imgPath, outImgPath;
static std::chrono::time_point<std::chrono::high_resolution_clock> start;

std::atomic<u32> speedMultiplier{1};

bool verifier = false,
    autorec = false;
extern u32 verbose;
u32 audioSampleRate = 8000;
u16 debuggerPort = 0,
    pexPort = 0,
    profiler = 0;

SDL *sdl;

uint8_t rgba[220*176*4];

bool loadEeprom( const std::string &fileName );
void writeEeprom( const std::string &fileName );

void parseArgs( int argc, char *argv[] ){
    for( u32 i=1; i<argc; ++i ){
	const std::string arg = argv[i];

	if( arg.empty() ) continue;

	if( arg[0] == '-' && arg.size() == 2 ){
	    switch( arg[1] ){
            case 'A':
		if( i+1 >= argc )
		    std::cout << "-A switch should be followed by audio sample rate." << std::endl;
		else
		    audioSampleRate = atoi( argv[++i] );
		break;
                
	    case 'r':
		autorec = true;
		break;

	    case 'V':
		verbose++;
		break;

	    case 'w':
		if( i+1 >= argc ) MMU::ignoreBadWrites = 1;
		else MMU::ignoreBadWrites = atoi( argv[++i] );
		break;

	    case 'W':
		MMU::ignoreBadWrites = ~0;
		break;

	    case 'e':
		if( i+1 >= argc )
		    std::cout << "-e switch should be followed by entry point address." << std::endl;
		else
		    SYS::vtorReset = strtoul( argv[++i], NULL, 16 );
		break;

	    case 's':
		if( i+1>=argc || !(sdl->screenshot = atoi( argv[++i] )) )
		    std::cout << "-s switch should be followed by frames to skip before taking a screenshot." << std::endl;
		break;

	    case 'g':
		debuggerPort = 1234;
		break;

	    case 'G':		
		if( i+1>=argc || !(debuggerPort = atoi( argv[++i] )) )
		    std::cout << "-G switch should be followed by port number." << std::endl;

		break;

	    case 'I':
		if( i+1>=argc )
		    std::cout << "-I should be followed by Fat32 SD image to read from." << std::endl;
		else
		    imgPath = argv[++i];
                break;

	    case 'o':
		    outImgPath = "out.img";
                    break;

	    case 'O':
		if( i+1>=argc )
		    std::cout << "-O should be followed by Fat32 SD image to write to." << std::endl;
		else
		    outImgPath = argv[++i];
		break;

	    case 'p':
		profiler = 1;
		break;
		
	    case 'P': // Try to guess hot functions instead of instructions. Might guess wrong.
		profiler = 2;
		break;

	    case 'v':
		#ifdef __linux__
		verifier = true;
		#else
		std::cout << "Verifier only available on Linux." << std::endl;
		#endif
		break;

            case 'x':
                pexPort = 2000;
                break;

            case 'X':
		if( i+1>=argc || !(pexPort = atoi( argv[++i] )) )
		    std::cout << "-X switch should be followed by port number." << std::endl;
                break;

	    default:
		std::cout << "Unrecognized switch \"" << arg << "\"." << std::endl;
		break;
	    }
	}else{
	    srcPath = argv[i];
	}

    }
}

volatile EmuState emustate = EmuState::RUNNING;

extern "C" void reset(){
    emustate = EmuState::STOPPED;
    if( !srcPath.empty() )
        loadBin( srcPath );
    CPU::reset();
    emustate = srcPath.empty() ? EmuState::STOPPED : EmuState::RUNNING;
}

// --- Runtime actions used by the ImGui menu (run on the emulation thread) ---

bool loadRomFile(const std::string &path) {
    const EmuState previous = emustate;
    emustate = EmuState::STOPPED;

    srcPath = std::regex_replace(path, std::regex(R"(\.elf$)", std::regex_constants::icase), ".bin");

    const bool fromArchive = convertFile(srcPath);
    if (!fromArchive && !loadBin(srcPath)) {
        std::cerr << "Error: Could not load file. [" << srcPath << "]" << std::endl;
        emustate = previous;
        return false;
    }

    eepromPath = std::regex_replace(srcPath, std::regex(R"(\.[a-z]*$)", std::regex_constants::icase), ".eeprom");
    loadEeprom(eepromPath);

    // A fresh boot: randomize RAM and reinitialize the peripherals, but keep
    // the SD image that convertFile() just built from the archive.
    MMU::init();
    if (fromArchive)
        SD::init("", outImgPath);
    else
        SD::init(imgPath, outImgPath);
    SPI::spi0Out(SD::write);

    CPU::init();
    CPU::reset();

    emustate = EmuState::RUNNING;
    return true;
}

void loadSdImageFile(const std::string &path) {
    if (!SD::init(path, outImgPath)) {
        std::cerr << "Error: Could not open image file. [" << path << "]" << std::endl;
        return;
    }
    imgPath = path;
    SPI::spi0Out(SD::write);
    CPU::reset();
}

void loadEepromFile(const std::string &path) {
    if (!loadEeprom(path)) {
        std::cerr << "Error: Could not read EEPROM file. [" << path << "]" << std::endl;
        return;
    }
    eepromPath = path;
}

void saveSdImageFile(const std::string &path) {
    if (!SD::image || SD::length == 0)
        return;
    std::ofstream os(path.c_str(), std::ios::binary);
    if (!os.is_open()) {
        std::cerr << "Error: Could not write SD image. [" << path << "]" << std::endl;
        return;
    }
    os.write(reinterpret_cast<const char *>(SD::image.get()), SD::length);
}

void saveEepromFile(const std::string &path) {
    FILE *fp = std::fopen(path.c_str(), "wb");
    if (!fp) {
        std::cerr << "Error: Could not write EEPROM file. [" << path << "]" << std::endl;
        return;
    }
    std::fwrite(MMU::eeprom, 1, sizeof(MMU::eeprom), fp);
    std::fclose(fp);
    MMU::eepromDirty = false;
}

void setAudioSampleRate(u32 rate) {
    AUDIO::init(rate);
    AUDIO_SDL::init(rate);
}

extern "C" void takeScreenshot(){
    saveSurfacePng( sdl->vscreen, "screenshot.png" );
}

void loop( void *_sdl ){
    SDL &sdl = *(SDL *)_sdl;

    sdl.emitEvents();

#ifdef POKITTO_ENABLE_MENU
    {
        // Refresh debug snapshots on the emulation thread (~10 Hz).
        static auto lastDebugPoll = std::chrono::steady_clock::now();
        const auto now = std::chrono::steady_clock::now();
        if (now - lastDebugPoll >= std::chrono::milliseconds(100)) {
            lastDebugPoll = now;
            DebugWindows::poll();
        }
    }
#endif

    GDB::update();
    VERIFY::update();

    switch( emustate ){
    case EmuState::JUST_STOPPED:
	break;
    case EmuState::STOPPED:
	break;

    case EmuState::RUNNING:
	
	GPIO::update();
	
	{
            static auto prevTime = std::chrono::high_resolution_clock::now().time_since_epoch();
            auto now = std::chrono::high_resolution_clock::now().time_since_epoch();
            auto delta = std::chrono::duration_cast<std::chrono::microseconds>(now - prevTime).count();
            if (delta > 100000) {
                delta = 100000;
            }
            const u32 speed = speedMultiplier.load(std::memory_order_relaxed);
            if (delta < 11000 && speed == 1) {
                std::this_thread::sleep_for(1ms);
            } else {
                prevTime = now;
                u32 max = (SYS::SYSPLLCTRL == 0x25 ? 72 : 45) * delta;
                if (speed == 0)
                    max = 0x7FFFFFFFu;
                else if (speed > 1)
                    max = u32(u64(max) * speed);

                for( u32 opcount=0; opcount<max && emustate == EmuState::RUNNING; ){
                    u32 tti = max-opcount;
                    tti = std::min( tti, SYS::update() );
                    tti = std::min( tti, TIMERS::update() );
                    tti = std::min( tti, PEX::update() );
                    auto ticks = CPU::cpuTotalTicks;
                    CPU::cpuNextEvent = CPU::cpuTotalTicks + tti;
                    CPU::thumbExecute();
                    opcount += CPU::cpuTotalTicks - ticks;
                }
            }

            // decltype(start) nextStart;
	    // while( ((nextStart = std::chrono::high_resolution_clock::now()) - start) < (1000ms/fps) )
            //     std::this_thread::sleep_for( 1ms );

            // start = nextStart;

	}
	    
	break;

    case EmuState::STEP:
	GPIO::update();
	CPU::cpuNextEvent = CPU::cpuTotalTicks + 1;
	CPU::thumbExecute();
	TIMERS::update();
	GDB::interrupt(GDB::InterruptKind::Step);

	break;

    }

    // SCREEN::LCD[ 1*220+1 ] = CPU::cpuTotalTicks;

    if( emustate != EmuState::RUNNING ){
	std::this_thread::sleep_for( 10ms );
    }

}

void drawLoop( void *_sdl ){
    ((SDL*)_sdl)->draw();
    ((SDL*)_sdl)->checkEvents();
}

std::thread cputhread;

// The Windows build uses the GUI subsystem (no console window), but when it is
// started from a terminal we still want the command-line output to show up
// there. Only attach when no output handle was inherited (i.e. not redirected).
static void attachParentConsole(){
#ifdef _WIN32
    if( GetStdHandle( STD_OUTPUT_HANDLE ) != nullptr )
        return;
    if( AttachConsole( ATTACH_PARENT_PROCESS ) ){
        std::freopen( "CONOUT$", "w", stdout );
        std::freopen( "CONOUT$", "w", stderr );
        std::freopen( "CONIN$", "r", stdin );
    }
#endif
}

int main( int argc, char * argv[] ){

    attachParentConsole();

    CPU::cpuNextEvent = 0;

    try{

        SDL sdl( SDL_INIT_VIDEO | SDL_INIT_TIMER | SDL_INIT_JOYSTICK | SDL_INIT_AUDIO );
	::sdl = &sdl;

        parseArgs( argc, argv );

        srcPath = std::regex_replace( srcPath, std::regex(R"(\.elf$)", std::regex_constants::icase), ".bin" );

        // With no file argument the window opens on an empty (black) screen;
        // a ROM can then be loaded from the menu.
        if( !srcPath.empty() ){
            if (convertFile(srcPath)) {
            } else if ( !loadBin( srcPath ) ){
                std::cerr << "Error: Could not load file. [" << srcPath << "]" << std::endl;
                return 1;
            }

            eepromPath = std::regex_replace( srcPath, std::regex(R"(\.[a-z]*$)", std::regex_constants::icase), ".eeprom");
            loadEeprom( eepromPath );
        } else {
            emustate = EmuState::STOPPED;
        }

	// A busy/invalid GDB port should not prevent the emulator from running.
	if( debuggerPort && !GDB::init( debuggerPort ) )
	    std::cerr << "Warning: could not start GDB server on port " << debuggerPort << std::endl;
        if( pexPort && !PEX::init( pexPort ) )
	    throw InitError("\\o/");

        MMU::init();
        if( !SD::init( imgPath, outImgPath ) ){
	    std::cerr << "Error: Could not open image file. ["
		      << imgPath
		      << "]"
		      << std::endl;
	    return 2;
	}
        SPI::spi0Out( SD::write );

        CPU::init();
        CPU::reset();

	if( profiler )
	    PROF::init( profiler == 2 );

	if( verifier )
	    VERIFY::init();

	if( autorec )
	    sdl.toggleRecording();

        start = std::chrono::high_resolution_clock::now();

        AUDIO::init(audioSampleRate);
        AUDIO_SDL::init(audioSampleRate);

	cputhread = std::thread( []( void *sdl ){
		while( !hasQuit )
		    loop(sdl);
	    }, (void *) &sdl );
	
	while( !hasQuit ){
	    drawLoop( &sdl );
	}

	cputhread.join();

        AUDIO_SDL::shutdown();
        SD::flush();
        writeEeprom(eepromPath);

        return 0;
    }
    catch ( const InitError & err )
    {
        std::cerr << "Error while initializing SDL:  "
                  << err.what()
                  << std::endl;
    }

    return 1;
}
