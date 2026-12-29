// GDB remote debugging stub (TCP server, native only).
//
// A worker thread owns the socket: it accepts one client, parses the
// `$payload#checksum` framing (with `}` escaping), ACK/NAK handling and
// NoAck mode, and queues decoded payloads for the emulation thread.
// GDB::update() runs on the emulation thread and dispatches one packet per
// call. All target state (registers, memory, breakpoints) is touched only
// there, except for atomic flags set by the worker thread.

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <list>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <SDL2/SDL_net.h>

#include "core/cpu.hpp"
#include "core/mmu.hpp"
#include "core/state.hpp"
#include "core/types.hpp"
#include "frontend/gdb.hpp"
#include "frontend/net.hpp"

extern volatile bool hasQuit;
extern u32 verbose;

namespace {

using lock = std::lock_guard<std::mutex>;

TCPsocket serverSock = nullptr;
TCPsocket clientSock = nullptr;
std::mutex clientMutex; // guards clientSock lifetime (send vs close)

std::list<std::string> inPackets;  // decoded payloads, worker -> emu thread
std::mutex inMutex;
std::list<std::string> outPackets; // framed replies awaiting ACK
std::mutex outMutex;

std::atomic<bool> noAckMode{false};
std::atomic<bool> interruptRequested{false};
std::atomic<bool> clientConnected{false};
std::atomic<bool> clientDisconnected{false};
std::thread worker;

bool getClient(TCPsocket &out) {
    lock guard(clientMutex);
    out = clientSock;
    return out != nullptr;
}

void setClient(TCPsocket sock) {
    lock guard(clientMutex);
    clientSock = sock;
    clientConnected = sock != nullptr;
}

void closeClient() {
    TCPsocket sock = nullptr;
    {
        lock guard(clientMutex);
        sock = clientSock;
        clientSock = nullptr;
        clientConnected = false;
    }
    if (sock)
        SDLNet_TCP_Close(sock);
}

// Send all bytes; returns false on error. Caller need not hold any lock.
bool sendAll(const std::string &data) {
    TCPsocket sock = nullptr;
    if (!getClient(sock))
        return false;
    lock guard(clientMutex);
    if (clientSock != sock)
        return false; // closed/replaced since we looked it up
    const char *p = data.data();
    int remaining = int(data.size());
    while (remaining > 0) {
        const int sent = SDLNet_TCP_Send(sock, p, remaining);
        if (sent <= 0)
            return false;
        p += sent;
        remaining -= sent;
    }
    return true;
}

std::string framePacket(const std::string &payload) {
    std::string wire;
    wire.reserve(payload.size() + 4);
    wire += '$';
    unsigned checksum = 0;
    for (char c : payload) {
        if (c == '$' || c == '#' || c == '}') {
            wire += '}';
            wire += char(c ^ 0x20);
            checksum += u8('}');
            checksum += u8(c ^ 0x20);
        } else {
            wire += c;
            checksum += u8(c);
        }
    }
    wire += '#';
    char hex[3];
    std::snprintf(hex, sizeof(hex), "%02x", checksum & 0xff);
    wire += hex;
    return wire;
}

void ackReceived() {
    lock guard(outMutex);
    if (!outPackets.empty())
        outPackets.pop_front();
    if (!outPackets.empty())
        sendAll(outPackets.front());
}

void nackReceived() {
    lock guard(outMutex);
    if (!outPackets.empty())
        sendAll(outPackets.front());
}

// Queue/send a reply payload (without framing). In ACK mode this is
// stop-and-wait: only the oldest outstanding packet is on the wire.
void writeReply(const std::string &payload) {
    if (verbose > 2)
        std::printf("\n>>(%s)\n", payload.c_str());
    if (!clientConnected.load())
        return;
    const std::string framed = framePacket(payload);
    if (noAckMode.load()) {
        sendAll(framed);
        return;
    }
    lock guard(outMutex);
    outPackets.push_back(framed);
    if (outPackets.size() == 1)
        sendAll(framed);
}

int hexValue(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

// Parse a hex number starting at `pos`; returns false when there are no digits.
bool parseHex(const std::string &s, size_t pos, u32 &value) {
    if (pos >= s.size())
        return false;
    u32 result = 0;
    bool any = false;
    while (pos < s.size()) {
        const int digit = hexValue(s[pos]);
        if (digit < 0)
            break;
        result = (result << 4) | u32(digit);
        ++pos;
        any = true;
    }
    value = result;
    return any;
}

void workerRun() {
    bool inPacket = false;
    bool escaped = false;
    int checksumDigitsLeft = 0;
    u32 checksumCalc = 0;
    u32 checksumRecv = 0;
    std::string payload;

    auto resetConnectionState = [&]() {
        {
            lock guard(inMutex);
            inPackets.clear();
        }
        {
            lock guard(outMutex);
            outPackets.clear();
        }
        payload.clear();
    };

    SDLNet_SocketSet socketSet = SDLNet_AllocSocketSet(1);
    if (!socketSet)
        return;

    while (!hasQuit) {
        TCPsocket sock = nullptr;
        if (!getClient(sock)) {
            sock = SDLNet_TCP_Accept(serverSock);
            if (!sock) {
                std::this_thread::sleep_for(std::chrono::milliseconds(50));
                continue;
            }
            setClient(sock);
            noAckMode.store(false);
            resetConnectionState();
            if (verbose > 2)
                std::printf("\nGDB client connected\n");
        }

        if (SDLNet_TCP_AddSocket(socketSet, sock) == -1) {
            closeClient();
            clientDisconnected.store(true);
            continue;
        }
        const int ready = SDLNet_CheckSockets(socketSet, 10);
        SDLNet_TCP_DelSocket(socketSet, sock);
        if (ready <= 0) {
            continue; // timeout or error: re-check hasQuit
        }

        char buffer[1024];
        const int received = SDLNet_TCP_Recv(sock, buffer, int(sizeof(buffer)));
        if (received <= 0) {
            closeClient();
            clientDisconnected.store(true);
            resetConnectionState();
            if (verbose > 2)
                std::printf("\nGDB client disconnected\n");
            continue;
        }

        for (int i = 0; i < received; ++i) {
            const char ch = buffer[i];

            if (!inPacket) {
                switch (ch) {
                case 3: // Ctrl-C: interrupt request
                    interruptRequested.store(true);
                    break;
                case '+':
                    ackReceived();
                    break;
                case '-':
                    nackReceived();
                    break;
                case '$':
                    inPacket = true;
                    escaped = false;
                    checksumCalc = 0;
                    checksumRecv = 0;
                    checksumDigitsLeft = 0;
                    payload.clear();
                    break;
                default:
                    break; // stray byte, ignore
                }
                continue;
            }

            if (checksumDigitsLeft > 0) {
                const int digit = hexValue(ch);
                checksumRecv = (checksumRecv << 4) | (digit < 0 ? 0xffffffffu : u32(digit));
                if (--checksumDigitsLeft == 0) {
                    inPacket = false;
                    escaped = false;
                    if ((checksumCalc & 0xff) == (checksumRecv & 0xff)) {
                        {
                            lock guard(inMutex);
                            inPackets.push_back(payload);
                        }
                        if (!noAckMode.load())
                            sendAll("+");
                    } else {
                        sendAll("-");
                    }
                    payload.clear();
                }
                continue;
            }

            if (escaped) {
                payload += char(ch ^ 0x20);
                checksumCalc += u8(ch);
                escaped = false;
            } else if (ch == '}') {
                checksumCalc += u8(ch);
                escaped = true;
            } else if (ch == '#') {
                checksumDigitsLeft = 2;
                checksumRecv = 0;
            } else {
                payload += ch;
                checksumCalc += u8(ch);
            }
        }
    }
    SDLNet_FreeSocketSet(socketSet);
}

constexpr u32 kMaxBreakpoints = 32;
struct Breakpoint {
    u32 addr;
    bool software; // Z0 = software, Z1 = hardware
};
std::vector<Breakpoint> breakpoints;
u32 breakpointIgnorePc = 0;
bool breakpointIgnoreValid = false;
bool wasContinued = false; // a continue/step was issued on this connection
enum class StopReason { None, SwBreak, HwBreak, Interrupt };
StopReason stopReason = StopReason::None;

void setPC(u32 value) {
    CPU::armNextPC = value & ~1u;
    CPU::reg[15].I = (value & ~1u) + 2;
    CPU::THUMB_PREFETCH();
}

// Prepare to resume so a breakpoint at the current PC does not immediately
// re-trigger.
void prepareResume() {
    stopReason = StopReason::None;
    const u32 pc = CPU::armNextPC & ~1u;
    breakpointIgnorePc = pc;
    breakpointIgnoreValid = std::any_of(breakpoints.begin(), breakpoints.end(),
        [pc](const Breakpoint &bp) { return bp.addr == pc; });
    wasContinued = true;
}

bool readRegister(u32 index, u32 &value) {
    if (index <= 14) {
        value = CPU::reg[index].I;
        return true;
    }
    if (index == 15) {
        value = CPU::armNextPC & ~1u;
        return true;
    }
    if (index >= 16 && index <= 24) { // reserved slots in armv6s-m numbering
        value = 0;
        return true;
    }
    if (index == 25 || index == 19 || index == 16) { // CPSR / xPSR
        CPU::CPUUpdateCPSR();
        value = CPU::reg[16].I;
        return true;
    }
    return false;
}

bool writeRegister(u32 index, u32 value) {
    if (index <= 14) {
        CPU::reg[index].I = value;
        return true;
    }
    if (index == 15) {
        setPC(value);
        return true;
    }
    if (index == 16 || index == 19 || index == 25) {
        CPU::reg[16].I = value;
        CPU::CPUUpdateFlags();
        return true;
    }
    return false;
}

std::string hex32(u32 value) {
    // Little-endian byte order as expected by the GDB remote protocol.
    char buf[16];
    std::snprintf(buf, sizeof(buf), "%02x%02x%02x%02x", value & 0xff,
                  (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff);
    return buf;
}

bool parseRegisterValue(const std::string &s, size_t pos, u32 &value) {
    if (pos + 8 > s.size())
        return false;
    value = 0;
    for (u32 i = 0; i < 4; ++i) {
        const int hi = hexValue(s[pos + i * 2]);
        const int lo = hexValue(s[pos + i * 2 + 1]);
        if (hi < 0 || lo < 0)
            return false;
        value |= u32((hi << 4) | lo) << (8 * i);
    }
    return true;
}

const char *kTargetXml =
    "<?xml version=\"1.0\"?>"
    "<!DOCTYPE target SYSTEM \"gdb-target.dtd\">"
    "<target>"
    "<architecture>armv6s-m</architecture>"
    "<feature name=\"org.gnu.gdb.arm.core\">"
    "<reg name=\"r0\" bitsize=\"32\"/>"
    "<reg name=\"r1\" bitsize=\"32\"/>"
    "<reg name=\"r2\" bitsize=\"32\"/>"
    "<reg name=\"r3\" bitsize=\"32\"/>"
    "<reg name=\"r4\" bitsize=\"32\"/>"
    "<reg name=\"r5\" bitsize=\"32\"/>"
    "<reg name=\"r6\" bitsize=\"32\"/>"
    "<reg name=\"r7\" bitsize=\"32\"/>"
    "<reg name=\"r8\" bitsize=\"32\"/>"
    "<reg name=\"r9\" bitsize=\"32\"/>"
    "<reg name=\"r10\" bitsize=\"32\"/>"
    "<reg name=\"r11\" bitsize=\"32\"/>"
    "<reg name=\"r12\" bitsize=\"32\"/>"
    "<reg name=\"sp\" bitsize=\"32\" type=\"data_ptr\"/>"
    "<reg name=\"lr\" bitsize=\"32\"/>"
    "<reg name=\"pc\" bitsize=\"32\" type=\"code_ptr\"/>"
    "<reg name=\"cpsr\" bitsize=\"32\"/>"
    "</feature>"
    "</target>";

const char *kMemoryMapXml =
    "<memory-map>"
    "<memory type=\"ram\" start=\"0x20004000\" length=\"0x800\"/>"
    "<memory type=\"ram\" start=\"0x20000000\" length=\"0x800\"/>"
    "<memory type=\"ram\" start=\"0x10000000\" length=\"0x8000\"/>"
    "<memory type=\"rom\" start=\"0x00000000\" length=\"0x40000\"/>"
    "</memory-map>";

// Reply to a qXfer:<...> read request, honoring offset/length chunking.
// The "...:offset,length" suffix uses decimal values.
void replyXfer(const std::string &cmd, const std::string &data) {
    u32 offset = 0;
    u32 length = u32(data.size());
    const size_t comma = cmd.rfind(',');
    const size_t colon = comma == std::string::npos ? std::string::npos
                                                    : cmd.rfind(':', comma);
    if (comma != std::string::npos && colon != std::string::npos) {
        char *end = nullptr;
        offset = u32(std::strtoul(cmd.c_str() + colon + 1, &end, 10));
        if (end && *end == ',')
            length = u32(std::strtoul(end + 1, nullptr, 10));
    }
    if (offset >= data.size()) {
        writeReply("l");
        return;
    }
    const size_t chunk = std::min<size_t>(length, data.size() - offset);
    const bool last = offset + chunk >= data.size();
    writeReply(std::string(last ? "l" : "m") + data.substr(offset, chunk));
}

void handlePacket(const std::string &cmd) {
    if (cmd.empty())
        return;

    switch (cmd[0]) {
    case 'c': { // continue [addr]
        u32 addr = 0;
        if (parseHex(cmd, 1, addr))
            setPC(addr);
        prepareResume();
        emustate = EmuState::RUNNING;
        break; // no reply until the target stops
    }

    case 's': { // step [addr]
        u32 addr = 0;
        if (parseHex(cmd, 1, addr))
            setPC(addr);
        prepareResume();
        emustate = EmuState::STEP;
        break; // no reply until the step completes (T05)
    }

    case '?':
        writeReply("S05");
        break;

    case 'k':
        hasQuit = true;
        break;

    case 'v': {
        if (cmd.rfind("vCont?", 0) == 0) {
            writeReply("vContSupported+;c;s;t");
            break;
        }
        if (cmd.rfind("vCont;", 0) == 0) {
            const char action = cmd.size() > 6 ? cmd[6] : 0;
            if (action == 'c' || action == 'C') {
                prepareResume();
                emustate = EmuState::RUNNING;
            } else if (action == 's' || action == 'S' || action == 't') {
                prepareResume();
                emustate = EmuState::STEP;
            } else {
                writeReply("");
            }
            break;
        }
        writeReply("");
        break;
    }

    case 'g': {
        std::string out;
        out.reserve(17 * 8);
        for (u32 i = 0; i < 17; ++i) {
            u32 value = 0;
            readRegister(i, value);
            out += hex32(value);
        }
        writeReply(out);
        break;
    }

    case 'G': {
        bool ok = cmd.size() >= 1 + 26 * 8;
        for (u32 i = 0; ok && i < 26; ++i) {
            u32 value = 0;
            ok = parseRegisterValue(cmd, 1 + i * 8, value) && writeRegister(i, value);
        }
        writeReply(ok ? "OK" : "E01");
        break;
    }

    case 'p': {
        u32 index = 0;
        u32 value = 0;
        if (!parseHex(cmd, 1, index) || !readRegister(index, value)) {
            writeReply("E01");
            break;
        }
        writeReply(hex32(value));
        break;
    }

    case 'P': { // P<reg>=<hex32>
        u32 index = 0;
        u32 value = 0;
        const size_t nonDigit = cmd.find_first_not_of("0123456789abcdefABCDEF", 1);
        const size_t eq = cmd.find('=');
        if (eq == std::string::npos ||
            (nonDigit != std::string::npos && nonDigit != eq) ||
            !parseHex(cmd, 1, index) || !parseRegisterValue(cmd, eq + 1, value) ||
            !writeRegister(index, value)) {
            writeReply("E01");
        } else {
            writeReply("OK");
        }
        break;
    }

    case 'm': { // read memory: m<addr>,<len>
        u32 addr = 0, len = 0;
        const size_t comma = cmd.find(',');
        if (!parseHex(cmd, 1, addr) || comma == std::string::npos ||
            !parseHex(cmd, comma + 1, len) || len > 8192) {
            writeReply("E01");
            break;
        }
        std::string out;
        out.reserve(len * 2);
        char byteHex[3];
        for (u32 i = 0; i < len; ++i) {
            if (u64(addr) + i > 0x30000000ull) {
                out.clear();
                break;
            }
            std::snprintf(byteHex, sizeof(byteHex), "%02x", u32(MMU::read8(addr + i)));
            out += byteHex;
        }
        writeReply(out.empty() && len > 0 ? "E01" : out);
        break;
    }

    case 'M': { // write memory: M<addr>,<len>:<hex data>
        u32 addr = 0, len = 0;
        const size_t comma = cmd.find(',');
        const size_t colon = cmd.find(':', comma == std::string::npos ? 0 : comma);
        if (!parseHex(cmd, 1, addr) || comma == std::string::npos ||
            !parseHex(cmd, comma + 1, len) || colon == std::string::npos) {
            writeReply("E01");
            break;
        }
        const size_t available = (cmd.size() - colon - 1) / 2;
        const u32 count = u32(std::min<size_t>(len, available));
        bool ok = true;
        for (u32 i = 0; i < count; ++i) {
            const u64 cur = u64(addr) + i;
            if (cur > 0x30000000ull) {
                ok = false;
                break;
            }
            const std::string pair = cmd.substr(colon + 1 + i * 2, 2);
            char *end = nullptr;
            const long byte = std::strtol(pair.c_str(), &end, 16);
            if (!end || *end != 0) {
                ok = false;
                break;
            }
            if (cur < sizeof(MMU::flash))
                MMU::flash[cur] = u8(byte);
            else
                MMU::write8(u32(cur), u8(byte));
        }
        if (ok)
            CPU::THUMB_PREFETCH();
        writeReply(ok ? "OK" : "E01");
        break;
    }

    case 'Z':
    case 'z': { // insert/remove breakpoint: Z<type>,<addr>,<kind>
        u32 type = 0, addr = 0;
        const size_t comma = cmd.find(',');
        const bool ok = cmd.size() > 2 && parseHex(cmd, 1, type) &&
                        comma != std::string::npos && parseHex(cmd, comma + 1, addr) &&
                        (type == 0 || type == 1);
        if (!ok) {
            writeReply("");
            break;
        }
        const u32 pc = addr & ~1u;
        const bool software = (type == 0);
        auto it = std::find_if(breakpoints.begin(), breakpoints.end(),
            [pc, software](const Breakpoint &bp) {
                return bp.addr == pc && bp.software == software;
            });
        if (cmd[0] == 'Z') {
            if (it == breakpoints.end()) {
                if (breakpoints.size() >= kMaxBreakpoints) {
                    writeReply("E01");
                    break;
                }
                breakpoints.push_back({pc, software});
            }
        } else if (it != breakpoints.end()) {
            breakpoints.erase(it);
        }
        writeReply("OK");
        break;
    }

    case 'D': // detach
        breakpoints.clear();
        prepareResume();
        emustate = EmuState::RUNNING;
        writeReply("OK");
        break;

    case 'H': // set thread: single-threaded target
        writeReply("OK");
        break;

    case 'T': { // thread alive: T<tid>
        u32 tid = 0;
        writeReply(parseHex(cmd, 1, tid) && tid == 1 ? "OK" : "");
        break;
    }

    case 'Q':
        if (cmd.rfind("QStartNoAckMode", 0) == 0) {
            noAckMode.store(true);
            writeReply("OK");
            break;
        }
        writeReply("");
        break;

    case 'q': {
        if (cmd.rfind("qSupported", 0) == 0) {
            writeReply("PacketSize=3fff;swbreak+;hwbreak+;vContSupported+;"
                       "QStartNoAckMode+;qXfer:features:read+;qXfer:memory-map:read+");
        } else if (cmd.rfind("qXfer:features:read", 0) == 0) {
            if (cmd.find("target.xml") != std::string::npos)
                replyXfer(cmd, kTargetXml);
            else
                writeReply("l"); // no features
        } else if (cmd.rfind("qXfer:memory-map:read", 0) == 0) {
            replyXfer(cmd, kMemoryMapXml);
        } else if (cmd.rfind("qRcmd,7265736574", 0) == 0) { // "monitor reset"
            breakpoints.clear();
            breakpointIgnoreValid = false;
            CPU::reset();
            CPU::THUMB_PREFETCH();
            emustate = EmuState::STOPPED;
            writeReply("OK");
        } else if (cmd.rfind("qSymbol", 0) == 0) {
            writeReply("OK");
        } else if (cmd.rfind("qAttached", 0) == 0) {
            writeReply("1");
        } else if (cmd.rfind("qC", 0) == 0) {
            writeReply("QC1");
        } else if (cmd.rfind("qfThreadInfo", 0) == 0) {
            writeReply("m1");
        } else if (cmd.rfind("qsThreadInfo", 0) == 0) {
            writeReply("l");
        } else {
            writeReply("");
        }
        break;
    }

    default:
        writeReply("");
        break;
    }
}

} // namespace

namespace GDB {

bool init(u32 port) {
    NetManager::hold();
    emustate = EmuState::STOPPED;

    if (port == 0)
        port = 1234;

    IPaddress ip;
    if (SDLNet_ResolveHost(&ip, nullptr, port) == -1) {
        std::printf("SDLNet_ResolveHost: %s\n", SDLNet_GetError());
        NetManager::release();
        return false;
    }

    serverSock = SDLNet_TCP_Open(&ip);
    if (!serverSock) {
        std::printf("SDLNet_TCP_Open: %s\n", SDLNet_GetError());
        NetManager::release();
        return false;
    }

    worker = std::thread(workerRun);

    atexit([]() {
        hasQuit = true;
        if (worker.joinable())
            worker.join();
        closeClient();
        if (serverSock)
            SDLNet_TCP_Close(serverSock);
        NetManager::release();
    });

    return true;
}

bool connected() {
    return clientConnected.load();
}

void interrupt(InterruptKind kind) {
    if (kind == InterruptKind::User && stopReason == StopReason::None)
        stopReason = StopReason::Interrupt;
    else if (kind == InterruptKind::Breakpoint && stopReason == StopReason::None)
        stopReason = StopReason::SwBreak; // BKPT instruction
    // Step leaves stopReason as None -> plain T05 (SIGTRAP).
    emustate = EmuState::JUST_STOPPED;
    CPU::cpuNextEvent = CPU::cpuTotalTicks;
}

bool breakpointAt(u32 pc, bool &software) {
    if (breakpoints.empty())
        return false;
    pc &= ~1u;
    if (breakpointIgnoreValid && pc == breakpointIgnorePc) {
        breakpointIgnoreValid = false;
        return false;
    }
    const auto it = std::find_if(breakpoints.begin(), breakpoints.end(),
        [pc](const Breakpoint &bp) { return bp.addr == pc; });
    if (it == breakpoints.end())
        return false;
    software = it->software;
    stopReason = software ? StopReason::SwBreak : StopReason::HwBreak;
    return true;
}

void update() {
    if (!serverSock)
        return;

    if (interruptRequested.exchange(false))
        interrupt();

    if (clientDisconnected.exchange(false)) {
        breakpoints.clear();
        breakpointIgnoreValid = false;
        stopReason = StopReason::None;
        // A client that had ever continued expects the game to keep running
        // after it goes away; a client that only connected/inspected leaves
        // the initial halt in place for the next connection.
        if (wasContinued && (emustate == EmuState::STOPPED ||
                             emustate == EmuState::JUST_STOPPED))
            emustate = EmuState::RUNNING;
        wasContinued = false;
    }

    if (emustate == EmuState::JUST_STOPPED) {
        std::string stop;
        if (stopReason == StopReason::Interrupt) {
            stop = "T02thread:1;"; // SIGINT: user requested a pause/interrupt
        } else {
            stop = "T05thread:1;";
            if (stopReason == StopReason::SwBreak)
                stop += "swbreak:;";
            else if (stopReason == StopReason::HwBreak)
                stop += "hwbreak:;";
        }
        stopReason = StopReason::None;
        writeReply(stop);
        emustate = EmuState::STOPPED;
    }

    std::string cmd;
    {
        lock guard(inMutex);
        if (inPackets.empty())
            return;
        cmd = inPackets.front();
        inPackets.pop_front();
    }
    handlePacket(cmd);
}

} // namespace GDB
