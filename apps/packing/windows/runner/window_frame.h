// Window frame persistence (Build 11): size/position/maximized in
// HKCU\Software\EcoMate\WindowFrame, physical pixels + the DPI they
// were captured at, so restore can rescale when the display setup
// changed. No new dependency; the registry is the native store.
#ifndef RUNNER_WINDOW_FRAME_H_
#define RUNNER_WINDOW_FRAME_H_

#include <windows.h>

namespace window_frame {

constexpr const wchar_t kRegKey[] = L"Software\\EcoMate\\WindowFrame";

struct Frame {
  int x = 10;
  int y = 10;
  int width = 1280;
  int height = 720;
  int dpi = 96;
  bool maximized = false;
};

inline bool Load(Frame* frame) {
  HKEY key = nullptr;
  if (RegOpenKeyEx(HKEY_CURRENT_USER, kRegKey, 0, KEY_READ, &key) !=
      ERROR_SUCCESS) {
    return false;
  }
  auto read_dword = [&](const wchar_t* name, int* out) {
    DWORD value = 0;
    DWORD size = sizeof(value);
    if (RegQueryValueEx(key, name, nullptr, nullptr,
                        reinterpret_cast<BYTE*>(&value),
                        &size) == ERROR_SUCCESS) {
      *out = static_cast<int>(value);
      return true;
    }
    return false;
  };
  int maximized = 0;
  bool ok = read_dword(L"x", &frame->x) && read_dword(L"y", &frame->y) &&
            read_dword(L"width", &frame->width) &&
            read_dword(L"height", &frame->height);
  read_dword(L"dpi", &frame->dpi);
  if (read_dword(L"maximized", &maximized)) {
    frame->maximized = maximized != 0;
  }
  RegCloseKey(key);
  if (frame->dpi <= 0) frame->dpi = 96;
  return ok && frame->width > 0 && frame->height > 0;
}

inline void Save(HWND hwnd) {
  WINDOWPLACEMENT placement{};
  placement.length = sizeof(placement);
  if (!GetWindowPlacement(hwnd, &placement)) {
    return;
  }
  const RECT& rect = placement.rcNormalPosition;
  HKEY key = nullptr;
  if (RegCreateKeyEx(HKEY_CURRENT_USER, kRegKey, 0, nullptr, 0,
                     KEY_WRITE, nullptr, &key,
                     nullptr) != ERROR_SUCCESS) {
    return;
  }
  auto write_dword = [&](const wchar_t* name, int value) {
    DWORD dword = static_cast<DWORD>(value);
    RegSetValueEx(key, name, 0, REG_DWORD,
                  reinterpret_cast<const BYTE*>(&dword), sizeof(dword));
  };
  write_dword(L"x", rect.left);
  write_dword(L"y", rect.top);
  write_dword(L"width", rect.right - rect.left);
  write_dword(L"height", rect.bottom - rect.top);
  UINT dpi = GetDpiForWindow(hwnd);
  write_dword(L"dpi", dpi == 0 ? 96 : static_cast<int>(dpi));
  write_dword(L"maximized",
              placement.showCmd == SW_SHOWMAXIMIZED ? 1 : 0);
  RegCloseKey(key);
}

}  // namespace window_frame

#endif  // RUNNER_WINDOW_FRAME_H_
