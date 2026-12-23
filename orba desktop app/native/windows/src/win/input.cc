// Input synthesis via SendInput (design §9). All input goes to the
// one window the bridge named, after that window is brought to the
// foreground and verified as the foreground window — SendInput is
// system-wide, so focus verification is the containment.
//
// Coordinates arrive window-relative (design §3: resolved against
// the window's bounds) and are converted here against the live
// window rectangle, then normalized over the virtual desktop for
// MOUSEEVENTF_ABSOLUTE.
//
// Held-state discipline (design §6): every key or button this layer
// presses is recorded; opInputRelease sends the matching releases
// for anything still held, including when the bridge's own record
// of held input (the "key:<chord>" labels) is what arrives.
#ifdef _WIN32

#include <windows.h>

#include <cstdlib>
#include <map>
#include <mutex>
#include <set>
#include <string>
#include <vector>

#include "../platform.h"
#include "util.h"

namespace orba {
namespace win {
namespace {

struct InputState {
  std::mutex mutex;
  std::set<WORD> pressedKeys;                       // virtual-key codes currently down
  std::set<std::string> pressedButtons;             // "left" | "right" | "middle"
  std::map<std::string, std::vector<WORD>> heldByLabel;  // bridge label -> VK codes down
};

InputState& inputState() {
  static InputState state;
  return state;
}

void sendInputs(std::vector<INPUT>& inputs, const char* what) {
  if (inputs.empty()) return;
  UINT sent = SendInput(static_cast<UINT>(inputs.size()), inputs.data(), sizeof(INPUT));
  if (sent != inputs.size()) throw osError(std::string("input could not be delivered (") + what + ")");
}

INPUT mouseEvent(DWORD flags, LONG dx, LONG dy, DWORD data = 0) {
  INPUT in{};
  in.type = INPUT_MOUSE;
  in.mi.dx = dx;
  in.mi.dy = dy;
  in.mi.mouseData = data;
  in.mi.dwFlags = flags;
  return in;
}

INPUT keyEvent(WORD vk, bool up, WORD scan = 0, DWORD flags = 0) {
  INPUT in{};
  in.type = INPUT_KEYBOARD;
  in.ki.wVk = vk;
  in.ki.wScan = scan;
  in.ki.dwFlags = flags | (up ? KEYEVENTF_KEYUP : 0);
  return in;
}

// Window-relative point -> normalized absolute coordinates for
// MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK.
void toAbsolute(double windowX, double windowY, const RECT& rect, LONG& outX, LONG& outY) {
  double absX = rect.left + windowX;
  double absY = rect.top + windowY;
  int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
  int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
  int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
  int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  if (vw <= 1 || vh <= 1) throw OpError{"os-error", "virtual desktop metrics unavailable"};
  outX = static_cast<LONG>((absX - vx) * 65535.0 / (vw - 1));
  outY = static_cast<LONG>((absY - vy) * 65535.0 / (vh - 1));
}

HWND focusTarget(const std::string& handle) {
  HWND hwnd = decodeHandle(handle);
  DWORD pid = processIdForWindow(hwnd);
  if (processIsElevated(pid) && !selfIsElevated()) throw targetElevated();
  if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
  BringWindowToTop(hwnd);
  SetForegroundWindow(hwnd);
  if (GetForegroundWindow() != hwnd) {
    throw OpError{"os-error", "the target window could not be brought to the foreground"};
  }
  return hwnd;
}

DWORD buttonDownFlag(const std::string& button) {
  if (button == "right") return MOUSEEVENTF_RIGHTDOWN;
  if (button == "middle") return MOUSEEVENTF_MIDDLEDOWN;
  return MOUSEEVENTF_LEFTDOWN;
}
DWORD buttonUpFlag(const std::string& button) {
  if (button == "right") return MOUSEEVENTF_RIGHTUP;
  if (button == "middle") return MOUSEEVENTF_MIDDLEUP;
  return MOUSEEVENTF_LEFTUP;
}

void mouseClick(const Json& args, bool twice) {
  std::string handle, button = "left";
  args.find("windowHandle")->asStr(handle);
  if (const Json* b = args.find("button")) b->asStr(button);
  double x = 0, y = 0;
  args.find("x")->asNum(x);
  args.find("y")->asNum(y);
  HWND hwnd = focusTarget(handle);
  RECT rect{};
  if (!GetWindowRect(hwnd, &rect)) throw osError("the window bounds could not be read");
  LONG ax, ay;
  toAbsolute(x, y, rect, ax, ay);
  auto& state = inputState();
  for (int i = 0; i < (twice ? 2 : 1); ++i) {
    std::vector<INPUT> seq;
    seq.push_back(mouseEvent(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay));
    seq.push_back(mouseEvent(buttonDownFlag(button) | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay));
    seq.push_back(mouseEvent(buttonUpFlag(button) | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay));
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.pressedButtons.insert(button);
    }
    sendInputs(seq, "click");
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.pressedButtons.erase(button);
    }
    if (twice) Sleep(GetDoubleClickTime() / 2);
  }
}

void typeText(const Json& args) {
  std::string handle, text;
  args.find("windowHandle")->asStr(handle);
  args.find("text")->asStr(text);
  focusTarget(handle);
  std::wstring wide = widen(text);
  std::vector<INPUT> seq;
  seq.reserve(wide.size() * 2);
  for (wchar_t unit : wide) {
    // KEYEVENTF_UNICODE delivers the UTF-16 code unit directly;
    // surrogate pairs travel as two units, which is exactly the
    // form SendInput expects.
    seq.push_back(keyEvent(0, false, static_cast<WORD>(unit), KEYEVENTF_UNICODE));
    seq.push_back(keyEvent(0, true, static_cast<WORD>(unit), KEYEVENTF_UNICODE));
  }
  sendInputs(seq, "type");
}

WORD vkForNamedKey(const std::string& key) {
  static const std::map<std::string, WORD> kNamed = {
      {"Enter", VK_RETURN}, {"Escape", VK_ESCAPE}, {"Tab", VK_TAB}, {"Space", VK_SPACE},
      {"Backspace", VK_BACK}, {"Delete", VK_DELETE}, {"Insert", VK_INSERT}, {"Home", VK_HOME},
      {"End", VK_END}, {"PageUp", VK_PRIOR}, {"PageDown", VK_NEXT}, {"ArrowUp", VK_UP},
      {"ArrowDown", VK_DOWN}, {"ArrowLeft", VK_LEFT}, {"ArrowRight", VK_RIGHT},
      {"Control", VK_CONTROL}, {"Alt", VK_MENU}, {"Shift", VK_SHIFT}, {"Meta", VK_LWIN},
  };
  auto it = kNamed.find(key);
  if (it != kNamed.end()) return it->second;
  if (key.size() > 1 && key[0] == 'F') {
    int n = std::atoi(key.c_str() + 1);
    if (n >= 1 && n <= 12) return static_cast<WORD>(VK_F1 + (n - 1));
  }
  if (key.size() == 1) {
    SHORT scan = VkKeyScanW(static_cast<wchar_t>(key[0]));
    if (scan != -1) return static_cast<WORD>(LOBYTE(scan));
  }
  throw OpError{"invalid-arguments", "unmappable key in chord: " + key};
}

std::vector<std::string> splitChord(const std::string& chord) {
  std::vector<std::string> parts;
  size_t start = 0;
  for (;;) {
    size_t plus = chord.find('+', start);
    if (plus == std::string::npos) {
      parts.push_back(chord.substr(start));
      break;
    }
    parts.push_back(chord.substr(start, plus - start));
    start = plus + 1;
  }
  return parts;
}

void keyChord(const Json& args) {
  std::string handle, chord, action = "tap";
  args.find("windowHandle")->asStr(handle);
  args.find("chord")->asStr(chord);
  if (const Json* a = args.find("action")) a->asStr(action);
  focusTarget(handle);
  std::vector<WORD> vks;
  for (const auto& part : splitChord(chord)) vks.push_back(vkForNamedKey(part));
  auto& state = inputState();
  const std::string label = "key:" + chord;
  if (action == "tap" || action == "press") {
    std::vector<INPUT> seq;
    for (WORD vk : vks) seq.push_back(keyEvent(vk, false));
    sendInputs(seq, "key");
    std::lock_guard<std::mutex> lock(state.mutex);
    for (WORD vk : vks) state.pressedKeys.insert(vk);
    if (action == "press") state.heldByLabel[label] = vks;
  }
  if (action == "tap" || action == "release") {
    std::vector<INPUT> seq;
    for (auto it = vks.rbegin(); it != vks.rend(); ++it) seq.push_back(keyEvent(*it, true));
    sendInputs(seq, "key");
    std::lock_guard<std::mutex> lock(state.mutex);
    for (WORD vk : vks) state.pressedKeys.erase(vk);
    state.heldByLabel.erase(label);
  }
}

void scroll(const Json& args) {
  std::string handle;
  args.find("windowHandle")->asStr(handle);
  double dx = 0, dy = 0;
  if (const Json* v = args.find("deltaX")) v->asNum(dx);
  if (const Json* v = args.find("deltaY")) v->asNum(dy);
  HWND hwnd = focusTarget(handle);
  RECT rect{};
  if (!GetWindowRect(hwnd, &rect)) throw osError("the window bounds could not be read");
  // Wheel input lands at the cursor: park it over the window centre.
  SetCursorPos((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
  std::vector<INPUT> seq;
  if (dy != 0) seq.push_back(mouseEvent(MOUSEEVENTF_WHEEL, 0, 0, static_cast<DWORD>(static_cast<int>(dy))));
  if (dx != 0) seq.push_back(mouseEvent(MOUSEEVENTF_HWHEEL, 0, 0, static_cast<DWORD>(static_cast<int>(dx))));
  sendInputs(seq, "scroll");
}

}  // namespace
}  // namespace win

Json opInput(const Json& args) {
  std::string kind;
  args.find("kind")->asStr(kind);
  if (kind == "click") win::mouseClick(args, false);
  else if (kind == "doubleClick") win::mouseClick(args, true);
  else if (kind == "type") win::typeText(args);
  else if (kind == "key") win::keyChord(args);
  else if (kind == "scroll") win::scroll(args);
  else throw OpError{"invalid-arguments", "unknown input kind: " + kind};
  return Json::makeObj();
}

Json opInputRelease(const Json& args) {
  auto& state = win::inputState();
  std::vector<INPUT> seq;
  std::set<std::string> releasedLabels;
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    // Release by the bridge's labels first (its record of what a
    // task pressed), then anything this layer still tracks.
    if (const Json* held = args.find("held")) {
      for (const auto& el : held->arr) {
        std::string label;
        if (!el.asStr(label)) continue;
        auto it = state.heldByLabel.find(label);
        if (it != state.heldByLabel.end()) {
          for (auto vk = it->second.rbegin(); vk != it->second.rend(); ++vk) {
            seq.push_back(win::keyEvent(*vk, true));
            state.pressedKeys.erase(*vk);
          }
          state.heldByLabel.erase(it);
          releasedLabels.insert(label);
        }
      }
    }
    for (WORD vk : state.pressedKeys) seq.push_back(win::keyEvent(vk, true));
    state.pressedKeys.clear();
    state.heldByLabel.clear();
    for (const std::string& button : state.pressedButtons) {
      seq.push_back(win::mouseEvent(win::buttonUpFlag(button), 0, 0));
    }
    state.pressedButtons.clear();
  }
  if (!seq.empty()) {
    // Best effort by contract: release must never fail a stop.
    SendInput(static_cast<UINT>(seq.size()), seq.data(), sizeof(INPUT));
  }
  Json released = Json::makeArr();
  for (const auto& label : releasedLabels) released.arr.push_back(Json::makeStr(label));
  Json out = Json::makeObj();
  out.set("released", released);
  return out;
}

}  // namespace orba

#endif  // _WIN32
