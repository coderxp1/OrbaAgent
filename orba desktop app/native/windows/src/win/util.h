// Shared helpers for the Windows platform layer. Everything in this
// header exists only under _WIN32; the translation units that use it
// compile to nothing on other platforms.
//
// Privilege posture (COMPUTER-USE-DESIGN.md §8): this layer runs at
// the signed-in user's integrity level and contains no path that
// raises it. Where a target process runs at a higher integrity
// level, the helpers below DETECT that so operations can refuse with
// an explanation; nothing here attempts to cross the boundary.
#pragma once

#ifdef _WIN32

#include <windows.h>

#include <cstdint>
#include <string>

#include "../json.h"
#include "../protocol.h"

namespace orba {
namespace win {

// UTF-8 (protocol side) <-> UTF-16 (Win32 side) conversion.
std::string utf8(const std::wstring& wide);
std::wstring widen(const std::string& narrow);

// Initializes COM (MTA) once per calling thread. The add-on runs
// operations on async-work pool threads, and UIA client calls are
// apartment-safe under MTA. Throws OpError on failure.
void ensureCom();

// Minimal COM smart pointer (ATL is not assumed; this also keeps
// the sources checkable with non-MSVC Windows toolchains).
template <typename T>
class ComPtr {
 public:
  ComPtr() = default;
  ~ComPtr() { reset(); }
  ComPtr(const ComPtr&) = delete;
  ComPtr& operator=(const ComPtr&) = delete;
  ComPtr(ComPtr&& other) noexcept : ptr_(other.ptr_) { other.ptr_ = nullptr; }
  ComPtr& operator=(ComPtr&& other) noexcept {
    if (this != &other) {
      reset();
      ptr_ = other.ptr_;
      other.ptr_ = nullptr;
    }
    return *this;
  }
  T* get() const { return ptr_; }
  T* operator->() const { return ptr_; }
  explicit operator bool() const { return ptr_ != nullptr; }
  T** put() {
    reset();
    return &ptr_;
  }
  void reset(T* p = nullptr) {
    if (ptr_) ptr_->Release();
    ptr_ = p;
  }

 private:
  T* ptr_ = nullptr;
};

// Window handles cross the protocol as opaque strings:
// "win:" followed by the HWND value in uppercase hex.
std::string encodeHandle(HWND hwnd);
HWND decodeHandle(const std::string& handle);  // throws OpError

// App identity shared by window.list, app.list and app.launch:
// "<exe basename>#<16 hex digits of FNV-1a over the lowercase path>"
// keeps ids short (the bridge caps appId at 120 characters), stable
// across calls, and collision-safe for a single machine's app set.
std::string appIdForPath(const std::wstring& path);

// Process helpers. processPath returns "" when the process cannot
// be queried (protected process); callers treat that as unknown,
// never as a guess.
std::wstring processPath(DWORD pid);
DWORD processIdForWindow(HWND hwnd);

// Higher-integrity detection for the UIPI refusal (design §8).
bool processIsElevated(DWORD pid);
bool selfIsElevated();

OpError osError(const std::string& what, DWORD err = ::GetLastError());
OpError targetElevated();

}  // namespace win
}  // namespace orba

#endif  // _WIN32
