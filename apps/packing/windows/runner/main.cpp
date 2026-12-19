#include <flutter/dart_project.h>
#include <flutter/flutter_view_controller.h>
#include <windows.h>

#include "flutter_window.h"
#include "utils.h"
#include "window_frame.h"

// Per-flavour product name injected by CMake (ECOMATE_PRODUCT_NAME,
// e.g. "EcoMate Packing"); widen the narrow string literal for Win32.
#ifndef ECOMATE_PRODUCT_NAME
#define ECOMATE_PRODUCT_NAME "EcoMate"
#endif
#define ECOMATE_WIDEN2(x) L##x
#define ECOMATE_WIDEN(x) ECOMATE_WIDEN2(x)

int APIENTRY wWinMain(_In_ HINSTANCE instance, _In_opt_ HINSTANCE prev,
                      _In_ wchar_t *command_line, _In_ int show_command) {
  // Attach to console when present (e.g., 'flutter run') or create a
  // new console when running with a debugger.
  if (!::AttachConsole(ATTACH_PARENT_PROCESS) && ::IsDebuggerPresent()) {
    CreateAndAttachConsole();
  }

  // Initialize COM, so that it is available for use in the library and/or
  // plugins.
  ::CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

  flutter::DartProject project(L"data");

  std::vector<std::string> command_line_arguments =
      GetCommandLineArguments();

  project.set_dart_entrypoint_arguments(std::move(command_line_arguments));

  FlutterWindow window(project);
  Win32Window::Point origin(10, 10);
  Win32Window::Size size(1280, 720);

  // Window frame restore (Build 11): saved physical frame rescaled
  // to logical units for the monitor it lands on, clamped to the
  // 800x560 minimum and to the visible virtual screen so an
  // unplugged monitor can never strand the window off-screen.
  window_frame::Frame saved;
  if (window_frame::Load(&saved)) {
    POINT point{saved.x, saved.y};
    HMONITOR monitor = MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST);
    MONITORINFO info{};
    info.cbSize = sizeof(info);
    const int dpi = saved.dpi;
    if (GetMonitorInfo(monitor, &info)) {
      // Clamp the physical frame into this monitor's work area.
      const RECT& work = info.rcWork;
      int width = saved.width;
      int height = saved.height;
      int min_width = 800 * saved.dpi / 96;
      int min_height = 560 * saved.dpi / 96;
      if (width < min_width) width = min_width;
      if (height < min_height) height = min_height;
      if (width > work.right - work.left) width = work.right - work.left;
      if (height > work.bottom - work.top) {
        height = work.bottom - work.top;
      }
      int x = saved.x;
      int y = saved.y;
      if (x < work.left) x = work.left;
      if (y < work.top) y = work.top;
      if (x + width > work.right) x = work.right - width;
      if (y + height > work.bottom) y = work.bottom - height;
      // Physical -> logical (Create scales back by monitor DPI).
      origin = Win32Window::Point(x * 96 / dpi, y * 96 / dpi);
      size = Win32Window::Size(
          static_cast<unsigned int>(width * 96 / dpi),
          static_cast<unsigned int>(height * 96 / dpi));
      if (saved.maximized) {
        window.SetShowCommand(SW_SHOWMAXIMIZED);
      }
    }
  }

  if (!window.Create(ECOMATE_WIDEN(ECOMATE_PRODUCT_NAME), origin, size)) {
    return EXIT_FAILURE;
  }
  window.SetQuitOnClose(true);

  ::MSG msg;
  while (::GetMessage(&msg, nullptr, 0, 0)) {
    ::TranslateMessage(&msg);
    ::DispatchMessage(&msg);
  }

  ::CoUninitialize();
  return EXIT_SUCCESS;
}
