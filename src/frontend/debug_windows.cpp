// Native ImGui debug tools: serial viewer, editable EEPROM hex viewer,
// SD card browser and CPU/memory inspector.
//
// All core state is read on the emulation thread by poll() and consumed by
// draw() on the UI thread through the mutex-protected snapshot in State.

#include "frontend/debug_windows.hpp"

#ifdef POKITTO_ENABLE_MENU

#include <algorithm>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>

#include "imgui.h"
#include "portable-file-dialogs.h"

#include "frontend/sdl.hpp"

namespace DebugWindows {

    namespace {

        std::mutex mutex;
        State state;

        bool showSerial = false;
        bool showEeprom = false;
        bool showSd = false;
        bool showCpu = false;

        int serialFormat = 0; // 0 = text, 1 = hex
        bool serialAutoScroll = true;
        bool serialWrap = false;

        int eepromJumpOffset = 0;
        int eepromSearch = -1;
        int eepromEditOffset = -1;
        int eepromEditValue = 0;

        std::string sdPath;
        bool sdNeedsRefresh = true;

        constexpr size_t kMaxSerialLog = 256 * 1024;
        const u32 step16 = 16;
        const u32 step256 = 256;

        void appendSerial(const uint8_t *data, size_t size) {
            if (size == 0)
                return;
            state.serialLog.insert(state.serialLog.end(), data, data + size);
            if (state.serialLog.size() > kMaxSerialLog) {
                const size_t excess = state.serialLog.size() - kMaxSerialLog;
                state.serialLog.erase(state.serialLog.begin(),
                                      state.serialLog.begin() + excess);
            }
        }

        std::string printableChar(uint8_t b) {
            return (b >= 0x20 && b < 0x7f) ? std::string(1, char(b)) : ".";
        }

        std::string formatSdDate(uint16_t date, uint16_t time) {
            if (!date)
                return "";
            char buf[32];
            std::snprintf(buf, sizeof(buf), "%04u-%02u-%02u %02u:%02u",
                          1980 + ((date >> 9) & 0x7f), (date >> 5) & 0x0f,
                          date & 0x1f, (time >> 11) & 0x1f, (time >> 5) & 0x3f);
            return buf;
        }

        std::string formatSerial(const std::vector<uint8_t> &log, bool textMode) {
            std::string out;
            out.reserve(log.size() * (textMode ? 1 : 3));
            char buf[8];
            for (size_t i = 0; i < log.size(); ++i) {
                if (textMode) {
                    const uint8_t b = log[i];
                    if (b == '\n')
                        out += '\n';
                    else if (b >= 0x20 && b < 0x7f)
                        out += char(b);
                } else {
                    std::snprintf(buf, sizeof(buf), "%02X ", log[i]);
                    out += buf;
                    if ((i + 1) % 16 == 0)
                        out += '\n';
                }
            }
            return out;
        }

        State copyState() {
            std::lock_guard<std::mutex> lock(mutex);
            return state;
        }

        void drawSerial(SDL &sdl) {
            if (!showSerial)
                return;
            ImGui::SetNextWindowSize(ImVec2(540, 340), ImGuiCond_FirstUseEver);
            if (!ImGui::Begin("Serial Viewer", &showSerial)) {
                ImGui::End();
                return;
            }

            const State snap = copyState();
            if (ImGui::Button("Clear")) {
                {
                    std::lock_guard<std::mutex> lock(mutex);
                    state.serialLog.clear();
                }
                sdl.post([]() { emu_serial_clear(); });
            }
            ImGui::SameLine();
            const std::string text = formatSerial(snap.serialLog, serialFormat == 0);
            if (ImGui::Button("Copy"))
                ImGui::SetClipboardText(text.c_str());
            ImGui::SameLine();
            if (ImGui::Button("Save .log...")) {
                const std::string path =
                    pfd::save_file("Save serial log", "serial.log",
                                   {"Log files", "*.log *.txt", "All files", "*"})
                        .result();
                if (!path.empty()) {
                    std::ofstream os(path.c_str(), std::ios::binary);
                    os.write(reinterpret_cast<const char *>(snap.serialLog.data()),
                             std::streamsize(snap.serialLog.size()));
                }
            }
            ImGui::SameLine();
            ImGui::RadioButton("Text", &serialFormat, 0);
            ImGui::SameLine();
            ImGui::RadioButton("Hex", &serialFormat, 1);
            ImGui::SameLine();
            ImGui::Checkbox("Auto-scroll", &serialAutoScroll);
            ImGui::SameLine();
            ImGui::Checkbox("Wrap", &serialWrap);

            ImGui::Text("%zu bytes buffered, %u dropped",
                        snap.serialLog.size(), snap.serialDropped);
            ImGui::Separator();

            ImGui::BeginChild("##SerialText", ImVec2(0, 0), ImGuiChildFlags_Borders,
                              serialWrap ? 0 : ImGuiWindowFlags_HorizontalScrollbar);
            if (serialWrap)
                ImGui::TextWrapped("%s", text.c_str());
            else
                ImGui::TextUnformatted(text.c_str());
            if (serialAutoScroll && ImGui::GetScrollY() >= ImGui::GetScrollMaxY() - 4.0f)
                ImGui::SetScrollHereY(1.0f);
            ImGui::EndChild();
            ImGui::End();
        }

        void drawEeprom(SDL &sdl) {
            if (!showEeprom)
                return;
            ImGui::SetNextWindowSize(ImVec2(700, 460), ImGuiCond_FirstUseEver);
            if (!ImGui::Begin("EEPROM Viewer", &showEeprom)) {
                ImGui::End();
                return;
            }

            State snap = copyState();
            ImGui::Text("4096 bytes | %s", snap.eepromDirty ? "modified" : "clean");
            ImGui::SameLine();
            if (ImGui::Button("Load..."))
                sdl.pushEepromDialog(false);
            ImGui::SameLine();
            if (ImGui::Button("Save..."))
                sdl.pushEepromDialog(true);

            ImGui::SetNextItemWidth(130);
            if (ImGui::InputInt("Jump (0x)", &eepromJumpOffset, 16, 256)) {
                eepromJumpOffset = std::clamp(eepromJumpOffset, 0, 4095);
                ImGui::SetScrollY((eepromJumpOffset / 16) * ImGui::GetTextLineHeight());
            }
            ImGui::SameLine();
            ImGui::SetNextItemWidth(130);
            ImGui::InputInt("Find byte (0x)", &eepromSearch, 1, 16);
            if (eepromSearch < 0 || eepromSearch > 255)
                eepromSearch = -1;
            else {
                ImGui::SameLine();
                ImGui::Text("(%02X)", eepromSearch);
            }
            ImGui::TextUnformatted("Click a hex byte to edit it.");

            if (ImGui::BeginChild("##EepromGrid", ImVec2(0, 0),
                                  ImGuiChildFlags_Borders,
                                  ImGuiWindowFlags_HorizontalScrollbar)) {
                const float lineH = ImGui::GetTextLineHeightWithSpacing();
                ImGuiListClipper clipper;
                clipper.Begin(256, lineH);
                while (clipper.Step()) {
                    for (int row = clipper.DisplayStart; row < clipper.DisplayEnd; ++row) {
                        const int base = row * 16;
                        ImGui::Text("%04X:  ", base);
                        ImGui::SameLine();
                        for (int col = 0; col < 16; ++col) {
                            if (col > 0)
                                ImGui::SameLine(0.0f, 2.0f);
                            const int offset = base + col;
                            const uint8_t value = size_t(offset) < snap.eeprom.size()
                                                      ? snap.eeprom[offset] : 0;
                            const bool match = eepromSearch >= 0 &&
                                               int(value) == eepromSearch;
                            if (match)
                                ImGui::PushStyleColor(ImGuiCol_Button,
                                                      ImVec4(0.55f, 0.40f, 0.10f, 1.0f));
                            char label[4];
                            std::snprintf(label, sizeof(label), "%02X", value);
                            ImGui::PushID(offset);
                            if (ImGui::SmallButton(label)) {
                                eepromEditOffset = offset;
                                eepromEditValue = value;
                                ImGui::OpenPopup("##EditByte");
                            }
                            ImGui::PopID();
                            if (match)
                                ImGui::PopStyleColor();
                        }
                        ImGui::SameLine();
                        std::string ascii = " |";
                        for (int col = 0; col < 16; ++col) {
                            const int offset = base + col;
                            const uint8_t value = size_t(offset) < snap.eeprom.size()
                                                      ? snap.eeprom[offset] : 0;
                            ascii += printableChar(value);
                        }
                        ascii += '|';
                        ImGui::SameLine();
                        ImGui::TextUnformatted(ascii.c_str());
                    }
                }
            }
            ImGui::EndChild();

            if (ImGui::BeginPopup("##EditByte")) {
                if (eepromEditOffset >= 0) {
                    ImGui::Text("Byte at 0x%04X", eepromEditOffset);
                    ImGui::SetNextItemWidth(140);
                    if (ImGui::InputInt("Value (0x00-0xFF)", &eepromEditValue, 1, 16))
                        eepromEditValue = std::clamp(eepromEditValue, 0, 255);
                    if (ImGui::Button("Apply")) {
                        const int offset = eepromEditOffset;
                        const uint8_t value = uint8_t(eepromEditValue);
                        sdl.post([offset, value]() {
                            emu_eeprom_write_byte(uint32_t(offset), value);
                        });
                        ImGui::CloseCurrentPopup();
                    }
                    ImGui::SameLine();
                    if (ImGui::Button("Cancel"))
                        ImGui::CloseCurrentPopup();
                }
                ImGui::EndPopup();
            }
            ImGui::End();
        }

        void requestSdList(const std::string &path) {
            sdPath = path;
            std::lock_guard<std::mutex> lock(mutex);
            state.sdListRequest = path;
            sdNeedsRefresh = false;
        }

        void drawSd(SDL &sdl) {
            if (!showSd)
                return;
            ImGui::SetNextWindowSize(ImVec2(620, 420), ImGuiCond_FirstUseEver);
            if (!ImGui::Begin("SD Browser", &showSd)) {
                ImGui::End();
                return;
            }

            const State snap = copyState();
            if (sdNeedsRefresh)
                requestSdList(sdPath);
            if (ImGui::Button("Refresh"))
                requestSdList(sdPath);
            ImGui::SameLine();
            if (ImGui::Button("Up") && !sdPath.empty()) {
                const size_t slash = sdPath.find_last_of('/');
                requestSdList(slash == std::string::npos ? "" : sdPath.substr(0, slash));
            }
            ImGui::SameLine();
            if (ImGui::Button("Save SD Image..."))
                sdl.pushSdImageDialog(true);

            ImGui::Text("Path: /%s", sdPath.c_str());
            if (!snap.sdError.empty())
                ImGui::TextColored(ImVec4(1.0f, 0.4f, 0.4f, 1.0f), "%s",
                                   snap.sdError.c_str());
            ImGui::Separator();

            if (ImGui::BeginTable("##SdEntries", 4,
                                  ImGuiTableFlags_Resizable | ImGuiTableFlags_RowBg |
                                      ImGuiTableFlags_ScrollY)) {
                ImGui::TableSetupColumn("Name", ImGuiTableColumnFlags_WidthStretch);
                ImGui::TableSetupColumn("Size", ImGuiTableColumnFlags_WidthFixed, 90.0f);
                ImGui::TableSetupColumn("Modified", ImGuiTableColumnFlags_WidthFixed, 140.0f);
                ImGui::TableSetupColumn("Action", ImGuiTableColumnFlags_WidthFixed, 64.0f);
                ImGui::TableHeadersRow();

                for (size_t i = 0; i < snap.sdEntries.size(); ++i) {
                    const EmuSdEntry &entry = snap.sdEntries[i];
                    ImGui::PushID(int(i));
                    ImGui::TableNextRow();
                    ImGui::TableSetColumnIndex(0);
                    ImGui::TextUnformatted(entry.is_dir ? "[DIR]  " : "       ");
                    ImGui::SameLine();
                    ImGui::TextUnformatted(entry.name);
                    ImGui::TableSetColumnIndex(1);
                    if (!entry.is_dir)
                        ImGui::Text("%u", entry.size);
                    ImGui::TableSetColumnIndex(2);
                    ImGui::TextUnformatted(formatSdDate(entry.date, entry.time).c_str());
                    ImGui::TableSetColumnIndex(3);
                    const std::string full = sdPath.empty()
                                                 ? std::string(entry.name)
                                                 : sdPath + "/" + entry.name;
                    if (ImGui::SmallButton(entry.is_dir ? "Open" : "Save")) {
                        if (entry.is_dir) {
                            requestSdList(full);
                        } else {
                            std::lock_guard<std::mutex> lock(mutex);
                            state.sdFileRequest = full;
                            state.sdFileReady = false;
                            state.sdFileFailed = false;
                        }
                    }
                    ImGui::PopID();
                }
                ImGui::EndTable();
            }
            ImGui::TextUnformatted("Click Save on a file to export it to disk.");
            ImGui::End();
        }

        void drawCpu(SDL &sdl) {
            if (!showCpu)
                return;
            ImGui::SetNextWindowSize(ImVec2(500, 460), ImGuiCond_FirstUseEver);
            if (!ImGui::Begin("CPU & Memory", &showCpu)) {
                ImGui::End();
                return;
            }

            const State snap = copyState();
            ImGui::Text("PC: 0x%08X   CPSR: 0x%08X", snap.cpu.pc, snap.cpu.cpsr);
            ImGui::Text("SP: 0x%08X   LR:  0x%08X", snap.cpu.sp, snap.cpu.lr);
            ImGui::Text("Ticks: %llu", static_cast<unsigned long long>(snap.cpu.ticks));
            ImGui::Separator();
            for (int i = 0; i < 13; ++i) {
                if (i % 4 != 0)
                    ImGui::SameLine();
                ImGui::Text("R%-2d: %08X", i, snap.cpu.reg[i]);
            }
            ImGui::Separator();

            static const char *regions[] = {"Flash (0x00000000)", "SRAM (0x20000000)",
                                            "SRAM1 (0x20008000)", "USB SRAM (0x2000A000)"};
            static const uint32_t regionSizes[] = {0x40000, 0x8000, 0x800, 0x800};
            int region = int(snap.memRegion);
            if (ImGui::Combo("Region", &region, regions, 4)) {
                std::lock_guard<std::mutex> lock(mutex);
                state.memRegion = uint32_t(region);
                state.memOffset = 0;
            }
            uint32_t offset = snap.memOffset;
            if (ImGui::InputScalar("Offset", ImGuiDataType_U32, &offset,
                                   &step16, &step256, "%08X")) {
                offset = std::min(offset, regionSizes[region] - 1);
                std::lock_guard<std::mutex> lock(mutex);
                state.memOffset = offset;
            }
            ImGui::SameLine();
            ImGui::TextUnformatted("(refreshed automatically)");

            if (ImGui::BeginChild("##MemDump", ImVec2(0, 0),
                                  ImGuiChildFlags_Borders,
                                  ImGuiWindowFlags_HorizontalScrollbar)) {
                for (size_t row = 0; row < snap.memBytes.size(); row += 16) {
                    ImGui::Text("%04X:  ", offset + uint32_t(row));
                    ImGui::SameLine();
                    std::string hex;
                    std::string ascii = "|";
                    for (size_t col = 0; col < 16 && row + col < snap.memBytes.size(); ++col) {
                        const uint8_t b = snap.memBytes[row + col];
                        char buf[8];
                        std::snprintf(buf, sizeof(buf), "%02X ", b);
                        hex += buf;
                        ascii += printableChar(b);
                    }
                    ascii += '|';
                    ImGui::TextUnformatted(hex.c_str());
                    ImGui::SameLine();
                    ImGui::TextUnformatted(ascii.c_str());
                }
            }
            ImGui::EndChild();
            ImGui::End();
        }

    } // namespace

    bool anyOpen() {
        return showSerial || showEeprom || showSd || showCpu;
    }

    void toggleSerial() { showSerial = !showSerial; }
    void toggleEeprom() { showEeprom = !showEeprom; }
    void toggleSd()      { showSd = !showSd; }
    void toggleCpu()     { showCpu = !showCpu; }

    void poll() {
        if (!anyOpen())
            return;

        std::lock_guard<std::mutex> lock(mutex);

        uint8_t buf[16384];
        for (;;) {
            const uint32_t n = emu_serial_read(buf, sizeof(buf));
            if (n == 0)
                break;
            appendSerial(buf, n);
        }
        state.serialDropped = emu_serial_dropped();

        const uint8_t *eeprom = emu_get_eeprom_ptr();
        const uint32_t eepromSize = emu_get_eeprom_size();
        state.eeprom.assign(eeprom, eeprom + eepromSize);
        state.eepromDirty = emu_is_eeprom_dirty();
        emu_debug_snapshot(&state.cpu);

        const uint32_t regionSizes[] = {0x40000, 0x8000, 0x800, 0x800};
        const uint32_t reg = std::min(state.memRegion, 3u);
        state.memOffset = std::min(state.memOffset, regionSizes[reg] - 1);
        state.memBytes.resize(256);
        const uint32_t read = emu_debug_read_region(reg, state.memOffset,
                                                    state.memBytes.data(),
                                                    uint32_t(state.memBytes.size()));
        state.memBytes.resize(read);

        if (!state.sdListRequest.empty()) {
            const std::string path = state.sdListRequest;
            state.sdListRequest.clear();
            state.sdEntries.assign(256, EmuSdEntry{});
            const uint32_t count = emu_sd_list(path.c_str(), state.sdEntries.data(),
                                               uint32_t(state.sdEntries.size()));
            state.sdEntries.resize(count);
            state.sdListCurrent = path;
            state.sdError = (count == 0 && !path.empty()) ? "No readable directory" : "";
        }

        if (!state.sdFileRequest.empty()) {
            const std::string path = state.sdFileRequest;
            state.sdFileRequest.clear();
            state.sdFilePath = path;
            state.sdFileData.resize(32 * 1024 * 1024);
            const uint32_t readBytes = emu_sd_read_file(
                path.c_str(), state.sdFileData.data(),
                uint32_t(state.sdFileData.size()));
            state.sdFileData.resize(readBytes);
            state.sdFileReady = true;
            state.sdFileFailed = readBytes == 0;
        }
    }

    void draw(SDL &sdl) {
        // Take the completed export out of the shared state before showing a
        // modal file dialog, so the emulation thread's poll() never blocks.
        bool exportReady = false;
        bool exportFailed = false;
        std::string exportName;
        std::vector<uint8_t> exportData;
        {
            std::lock_guard<std::mutex> lock(mutex);
            if (state.sdFileReady) {
                state.sdFileReady = false;
                exportReady = true;
                exportFailed = state.sdFileFailed;
                exportName = state.sdFilePath;
                exportData.swap(state.sdFileData);
            }
        }
        if (exportReady) {
            const size_t slash = exportName.find_last_of('/');
            const std::string defaultName =
                slash == std::string::npos ? exportName : exportName.substr(slash + 1);
            if (!exportFailed && !exportData.empty()) {
                const std::string path = pfd::save_file(
                    "Export SD file", defaultName, {"All files", "*"}).result();
                if (!path.empty()) {
                    std::ofstream os(path.c_str(), std::ios::binary);
                    os.write(reinterpret_cast<const char *>(exportData.data()),
                             std::streamsize(exportData.size()));
                }
            } else {
                std::lock_guard<std::mutex> lock(mutex);
                state.sdError = "Could not read " + exportName;
            }
        }

        drawSerial(sdl);
        drawEeprom(sdl);
        drawSd(sdl);
        drawCpu(sdl);
    }

} // namespace DebugWindows

#endif // POKITTO_ENABLE_MENU
