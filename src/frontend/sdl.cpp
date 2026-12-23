#include "frontend/sdl.hpp"
#include <algorithm>
#include <cstring>
#include <math.h>
#if defined(POKITTO_ENABLE_GDB) || defined(POKITTO_ENABLE_PEX)
#include <SDL2/SDL_net.h>
#endif
#ifdef POKITTO_ENABLE_MENU
#include "imgui.h"
#include "imgui_impl_sdl2.h"
#include "imgui_impl_sdlrenderer2.h"
#endif
#include <mutex>
#include <atomic>
#include "core/cpu.hpp"
#include "frontend/gdb.hpp"
#include "core/gpio.hpp"
#include "core/screen.hpp"
#include "core/state.hpp"
#include "core/sd.hpp"
#include "core/adc.hpp"
#include "frontend/gif.h"
#include "frontend/net.hpp"

extern volatile EmuState emustate;
extern volatile bool hasQuit;
extern std::string srcPath;
extern "C" void reset();

GifWriter gif;

void scale2x(SDL_Surface *src, SDL_Surface *dst);

SDL::SDL( Uint32 flags )
{
    if ( SDL_Init( flags ) != 0 )
        throw InitError(SDL_GetError());

    canTakeScreenshot = (IMG_Init( IMG_INIT_PNG ) & IMG_INIT_PNG) == IMG_INIT_PNG;

    // Default to a 3x picture plus room for the menu and status bars.
    m_window = SDL_CreateWindow("PokittoEmu",
                             SDL_WINDOWPOS_UNDEFINED,
                             SDL_WINDOWPOS_UNDEFINED,
                             220*3, 176*3 + 48,
                             SDL_WINDOW_RESIZABLE);
    if( !m_window )
	throw InitError(SDL_GetError());

    // Prefer the GPU renderer, but keep a software fallback so the emulator
    // still runs on machines without hardware acceleration.
    m_renderer = SDL_CreateRenderer(
	m_window,
	-1,
	SDL_RENDERER_ACCELERATED
	);
    if( !m_renderer )
	m_renderer = SDL_CreateRenderer(
	    m_window,
	    -1,
	    SDL_RENDERER_SOFTWARE
	    );

    if( !m_renderer )
	throw InitError(SDL_GetError());

    // Crisp nearest-neighbour scaling. The emulated picture is placed in a
    // viewport below the menu bar (see SDL::viewport()).
    SDL_SetHint(SDL_HINT_RENDER_SCALE_QUALITY, "0");

    // One streaming RGB565 texture holds both the 1x and Scale2x images; only
    // the used region is uploaded and copied.
    m_texture = SDL_CreateTexture(
	m_renderer,
	SDL_PIXELFORMAT_RGB565,
	SDL_TEXTUREACCESS_STREAMING,
	2*220,
	2*176
	);
    if( !m_texture )
	throw InitError(SDL_GetError());

    recording = false;

    // Clear the window with a black background
    SDL_SetRenderDrawColor( m_renderer, 0, 0, 0, 255 );
    SDL_RenderClear( m_renderer );
    SDL_RenderPresent( m_renderer );

    vscreen = SDL_CreateRGBSurface(
	0, // flags
	220, // w
	176, // h
	16, // depth
	0xF800, // Rmask
	0x07E0, // Gmask
	0x001F, // Bmask
	0
	);

    vscreen2x = SDL_CreateRGBSurface(
	0, // flags
	2*220, // w
	2*176, // h
	16, // depth
	0xF800,
	0x07E0,
	0x001F,
	0
	);

    if( !vscreen || !vscreen2x )
	throw InitError(SDL_GetError());

    SDL_LockSurface(vscreen);
    std::memset(vscreen->pixels, 0, size_t(vscreen->pitch) * vscreen->h);
    SCREEN::dirty = true;
    SCREEN::LCD = (u16 *) vscreen->pixels;

    SDL_JoystickEventState(SDL_ENABLE);
    u32 numJoysticks = SDL_NumJoysticks();
    for( u32 i=0; i<numJoysticks; ++i ){
        joysticks[i] = SDL_JoystickOpen(i);
    }

#ifdef POKITTO_ENABLE_MENU
    IMGUI_CHECKVERSION();
    ImGui::CreateContext();
    ImGuiIO &io = ImGui::GetIO();
    io.ConfigFlags |= ImGuiConfigFlags_NavEnableKeyboard;
    io.IniFilename = nullptr; // no imgui.ini clutter next to the ROM
    ImGui::StyleColorsDark();
    ImGui_ImplSDL2_InitForSDLRenderer( m_window, m_renderer );
    ImGui_ImplSDLRenderer2_Init( m_renderer );
    fpsStart = SDL_GetTicks();
#endif
}

SDL::~SDL()
{
    for( auto js : joysticks )
        SDL_JoystickClose(js.second);

    hasQuit = true;

    if( recording )
	toggleRecording();

#ifdef POKITTO_ENABLE_MENU
    ImGui_ImplSDLRenderer2_Shutdown();
    ImGui_ImplSDL2_Shutdown();
    ImGui::DestroyContext();
#endif

    if( m_texture )
	SDL_DestroyTexture( m_texture );

    if( vscreen ){
	SDL_UnlockSurface(vscreen);
	SDL_FreeSurface(vscreen);
    }

    if( vscreen2x )
	SDL_FreeSurface(vscreen2x);

    IMG_Quit();

    if( m_renderer )
	SDL_DestroyRenderer( m_renderer );
    SDL_DestroyWindow( m_window );
    SDL_Quit();

}

void SDL::toggleRecording(){
    recording = !recording;
    std::lock_guard<std::mutex> gml(gifmut);

    if( recording ){
	gifNum++;
	std::string name = srcPath;
	name += ".";
	name += std::to_string(gifNum);
	name += ".gif";
	GifBegin( &gif, name.c_str(), 220, 176, 2 );
	delay = 10;
    }else{
	GifEnd( &gif );
    }

}

void SDL::savePNG(){
    gifNum++;
    std::string name = srcPath;
    name += ".";
    name += std::to_string(gifNum);
    name += ".png";

    IMG_SavePNG( vscreen, name.c_str() );
}

// extern std::atomic<u32> start, end;

void SDL::draw(){
    if( !SCREEN::dirty ){
	delay+=2;
#ifdef POKITTO_ENABLE_MENU
        // Keep the menu interactive while the emulated screen is static.
        const u32 now = SDL_GetTicks();
        if( now - lastIdleDraw >= 16 ){
            lastIdleDraw = now;
            SDL_RenderClear( m_renderer );
            drawMenu();
            const SDL_Rect dst = viewport();
            if(useScale2X){
                SDL_RenderCopy( m_renderer, m_texture, nullptr, &dst );
            }else{
                SDL_Rect src{0, 0, 220, 176};
                SDL_RenderCopy( m_renderer, m_texture, &src, &dst );
            }
            ImGui_ImplSDLRenderer2_RenderDrawData( ImGui::GetDrawData(), m_renderer );
            SDL_RenderPresent( m_renderer );
            return;
        }
#endif
	std::this_thread::sleep_for( 10ms );
	return;
    }
    SCREEN::dirty = false;

    SDL_UnlockSurface( vscreen );
    if(useScale2X){
        scale2x(vscreen, vscreen2x);
        SDL_UpdateTexture( m_texture, nullptr, vscreen2x->pixels, vscreen2x->pitch );
    }else{
        SDL_Rect region{0, 0, 220, 176};
        SDL_UpdateTexture( m_texture, &region, vscreen->pixels, vscreen->pitch );
    }
    SDL_LockSurface( vscreen );

    if( screenshot ){
	screenshot--;
	if( !screenshot )
	    savePNG();
    }

    bool blink = false;
    {
	std::lock_guard<std::mutex> gml(gifmut);
	if( recording && delay > 4 ){

	    uint8_t *rgbap = rgba;
	    for( u32 i=0; i<220*176; ++i ){
		u16 c = ((u16 *)SCREEN::LCD)[i];
		*rgbap++ = float(c >> 11) / 0x1F * 255.0f;
		*rgbap++ = float((c >> 5) & 0x3F) / 0x3F * 255.0f;
		*rgbap++ = float(c & 0x1F) / 0x1F * 255.0f;
		*rgbap++ = 255;
	    }

	    GifWriteFrame( &gif, (u8*) rgba, 220, 176, delay, 8 );
	    blink = true;
	    delay = 2;

	}

        /*
// audio debugging pixels
        ((u16*)vscreen->pixels)[ 3 * 220 + ((start*440)/(1<<13)) ] = 0x001F;

        ((u16*)vscreen->pixels)[ 7 * 220 + ((end*440)/(1<<13)) ] = 0x001F;

        ((u16*)vscreen->pixels)[ 11 * 220 + (CPU::cpuTotalTicks>>18)%220 ] = 0x001F;
        */

    }

    SDL_RenderClear( m_renderer );
#ifdef POKITTO_ENABLE_MENU
    drawMenu();
#endif
    const SDL_Rect dst = viewport();
    if(useScale2X){
        SDL_RenderCopy( m_renderer, m_texture, nullptr, &dst );
    }else{
        SDL_Rect src{0, 0, 220, 176};
        SDL_RenderCopy( m_renderer, m_texture, &src, &dst );
    }

    if( blink ){
        // Recording indicator drawn over the frame; never part of the GIF.
        SDL_Rect marker{dst.x + 3, dst.y + 3, 12, 12};
        SDL_SetRenderDrawColor(
            m_renderer,
            0xFF,
            u8(CPU::cpuTotalTicks),
            u8(~CPU::cpuTotalTicks),
            0xFF
            );
        SDL_RenderFillRect( m_renderer, &marker );
        SDL_SetRenderDrawColor( m_renderer, 0, 0, 0, 255 );
    }

#ifdef POKITTO_ENABLE_MENU
    ImGui_ImplSDLRenderer2_RenderDrawData( ImGui::GetDrawData(), m_renderer );
    updateFps();
#endif

    SDL_RenderPresent( m_renderer );

}

// Destination rectangle for the emulated picture: below the menu bar,
// aspect-ratio locked, optionally snapped to an integer scale.
SDL_Rect SDL::viewport(){
    int w = 220, h = 176;
    SDL_GetWindowSize( m_window, &w, &h );

#ifdef POKITTO_ENABLE_MENU
    const int menuHeight = int(ImGui::GetFrameHeight());
    const int statusHeight = int(ImGui::GetFrameHeight());
#else
    const int menuHeight = 0;
    const int statusHeight = 0;
#endif
    const int available = std::max( 1, h - menuHeight - statusHeight );
    const int srcW = useScale2X ? 440 : 220;
    const int srcH = useScale2X ? 352 : 176;

    float scale = std::min( float(w) / srcW, float(available) / srcH );
#ifdef POKITTO_ENABLE_MENU
    if( integerScale && scale >= 1.0f )
        scale = std::floor( scale );
#endif
    if( !(scale > 0.0f) )
        scale = 0.01f;

    const int dstW = std::max( 1, int(srcW * scale) );
    const int dstH = std::max( 1, int(srcH * scale) );
    return SDL_Rect{
        (w - dstW) / 2,
        menuHeight + (available - dstH) / 2,
        dstW,
        dstH
    };
}

void SDL::post(EventHandler handler){
    std::lock_guard<std::mutex> lock(eventmut);
    eventHandlers.push_back(std::move(handler));
}

void SDL::emitEvents(){
    std::lock_guard<std::mutex> lock(eventmut);

    for( EventHandler ev : eventHandlers ){
        ev();
    }

    eventHandlers.clear();
}


void SDL::checkEvents(){
    SDL_Event e;

    if( !joysticks.empty() ){
        ADC::DAT8 = (int32_t(SDL_JoystickGetAxis(joysticks.begin()->second, 4))>>1)+0x8000;
        ADC::DAT9 = (int32_t(-SDL_JoystickGetAxis(joysticks.begin()->second, 3))>>1)+0x8000;
    }else{
        ADC::DAT8 = 0x8000;
        ADC::DAT9 = 0x8000;
    }

    while (SDL_PollEvent(&e)) {
#ifdef POKITTO_ENABLE_MENU
        ImGui_ImplSDL2_ProcessEvent(&e);
        const bool menuCapturesKeyboard = ImGui::GetIO().WantCaptureKeyboard;
#else
        const bool menuCapturesKeyboard = false;
#endif
	std::lock_guard<std::mutex> lock(eventmut);

        if( e.type == SDL_WINDOWEVENT ){
            // The renderer rescales automatically; there is no window surface
            // to re-acquire anymore.
            continue;
        }

	if( e.type == SDL_QUIT ){
	    hasQuit = true;
	    return;
	}

        if( e.type == SDL_JOYBUTTONUP || e.type == SDL_JOYBUTTONDOWN ){
            u32 btnState = e.type == SDL_JOYBUTTONDOWN;
            switch( e.jbutton.button ){
            case 0: // a
		eventHandlers.push_back( [=](){
			GPIO::input(1,9,btnState);
		    } );
                break;
            case 1: // b
		eventHandlers.push_back( [=](){
			GPIO::input(1,4,btnState);
		    } );
                break;
            case 2: // c
		eventHandlers.push_back( [=](){
			GPIO::input(1,10,btnState);
		    } );
                break;
            case 3: // flash
		eventHandlers.push_back( [=](){
			GPIO::input(0,1,btnState);
		    } );
                break;
            }
        }else if( e.type == SDL_JOYAXISMOTION ){
            static int px = 0, py = 0;
            int x = 0, y = 0;
            const int deadzone = 1000;

            if( e.jaxis.axis == 0)
            {
                if( e.jaxis.value < -deadzone ) x = -1;
                else if( e.jaxis.value > deadzone ) x = 1;
            }

            if( e.jaxis.axis == 1)
            {
                if( e.jaxis.value < -deadzone ) y = -1;
                else if( e.jaxis.value > deadzone ) y = 1;
            }

            if( x != px ){

                if( px < 0 ){
                    eventHandlers.push_back( [=](){
                            GPIO::input(1,25,false);
                        } );
                }else if( px > 0 ){
                    eventHandlers.push_back( [=](){
                            GPIO::input(1,7,false);
                        } );
                }

                px = x;

                if( px < 0 ){
                    eventHandlers.push_back( [=](){
                            GPIO::input(1,25,true);
                        } );
                }else if( px > 0 ){
                    eventHandlers.push_back( [=](){
                            GPIO::input(1,7,true);
                        } );
                }
            }

            if( y != py ){

                if( py < 0 ){
                    eventHandlers.push_back( [=](){
                            GPIO::input(1,13,false);
                        } );
                }else if( py > 0 ){
                    eventHandlers.push_back( [=](){
                            GPIO::input(1,3,false);
                        } );
                }

                py = y;

                if( py < 0 ){
                    eventHandlers.push_back( [=](){
                            GPIO::input(1,13,true);
                        } );
                }else if( py > 0 ){
                    eventHandlers.push_back( [=](){
                            GPIO::input(1,3,true);
                        } );
                }

            }
        }

	if( e.type == SDL_KEYUP && !menuCapturesKeyboard ){
	    switch( e.key.keysym.sym ){
            case SDLK_w:
            {
                useScale2X = !useScale2X;
                SCREEN::dirty = true;
                break;
            }

	    case SDLK_ESCAPE:
		hasQuit = true;
		return;

	    case SDLK_F5:

		eventHandlers.push_back( [](){
			reset();
		    } );
		break;

	    case SDLK_F8:

		eventHandlers.push_back( [](){
                        if( GDB::connected() ){
                            if( emustate == EmuState::RUNNING )
                                GDB::interrupt();
                        }else{
                            if( emustate == EmuState::RUNNING )
                                emustate = EmuState::STOPPED;
                            else
                                emustate = EmuState::RUNNING;
                        }
		    });

		break;

	    case SDLK_F2:
		screenshot = 1;
		SCREEN::dirty = true;
		break;

	    case SDLK_F10:
		eventHandlers.push_back([=](){
			if( !SD::image || !SD::length )
			    return;

			std::ofstream os( "dump.img", std::ios::binary );

			if( os.is_open() )
			    os.write( reinterpret_cast<char *>(SD::image.get()), SD::length );

		    });
		break;

	    }
	}

	if( emustate == EmuState::STOPPED )
	    continue;

	if( (e.type == SDL_KEYDOWN || e.type == SDL_KEYUP) && !menuCapturesKeyboard ){
	    u32 btnState = e.type == SDL_KEYDOWN;
	    switch( e.key.keysym.sym ){
	    case SDLK_F3:
		if(e.type == SDL_KEYDOWN)
		    toggleRecording();
		break;

	    case SDLK_F9:
		eventHandlers.push_back( [](){
			GDB::interrupt();
		    } );
		break;

	    case SDLK_i:
	    case SDLK_UP:
		eventHandlers.push_back( [=](){
			GPIO::input(1,13,btnState);
			/*
			std::cout << std::hex
				  << int(MMU::read8(0xA0000020+13))
				  << btnState
				  << std::endl;
			*/
		    } );
		break;

	    case SDLK_k:
	    case SDLK_DOWN:
		eventHandlers.push_back( [=](){
			GPIO::input(1,3,btnState);
		    } );
		break;

	    case SDLK_j:
	    case SDLK_LEFT:
		eventHandlers.push_back( [=](){
			GPIO::input(1,25,btnState);
		    } );
		break;

	    case SDLK_l:
	    case SDLK_RIGHT:
		eventHandlers.push_back( [=](){
			GPIO::input(1,7,btnState);
		    } );
		break;

	    case SDLK_a:
		eventHandlers.push_back( [=](){
			GPIO::input(1,9,btnState);
		    } );
		break;
	    case SDLK_s:
	    case SDLK_b:
		eventHandlers.push_back( [=](){
			GPIO::input(1,4,btnState);
		    } );
		break;
	    case SDLK_d:
	    case SDLK_c:
		eventHandlers.push_back( [=](){
			GPIO::input(1,10,btnState);
		    } );
		break;
	    case SDLK_f:
		eventHandlers.push_back( [=](){
			GPIO::input(0,1,btnState);
		    } );
		break;

	    }
	}

    }
}

#if defined(POKITTO_ENABLE_GDB) || defined(POKITTO_ENABLE_PEX)
static std::mutex netmut;
int NetManager::count = 0;
using lock = std::lock_guard<std::mutex>;

void NetManager::hold(){
    lock mut(netmut);
    count++;
    if( count == 1 ){
        if( SDLNet_Init() == -1 )
            throw InitError("\\o/");
    }
}

void NetManager::release(){
    lock mut(netmut);
    count--;
    if(!count)
        SDLNet_Quit();
}
#endif
