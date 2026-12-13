#include "flutter_window.h"

#include <flutter/method_result_functions.h>
#include <flutter/standard_method_codec.h>

#include <optional>
#include <string>
#include <variant>

#include "flutter/generated_plugin_registrant.h"
#include "window_frame.h"


FlutterWindow::FlutterWindow(const flutter::DartProject& project)
    : project_(project) {}

FlutterWindow::~FlutterWindow() {}

bool FlutterWindow::OnCreate() {
  if (!Win32Window::OnCreate()) {
    return false;
  }

  RECT frame = GetClientArea();

  // The size here must match the window dimensions to avoid unnecessary surface
  // creation / destruction in the startup path.
  flutter_controller_ = std::make_unique<flutter::FlutterViewController>(
      frame.right - frame.left, frame.bottom - frame.top, project_);
  // Ensure that basic setup of the controller was successful.
  if (!flutter_controller_->engine() || !flutter_controller_->view()) {
    return false;
  }
  RegisterPlugins(flutter_controller_->engine());
  window_channel_ =
      std::make_unique<flutter::MethodChannel<flutter::EncodableValue>>(
          flutter_controller_->engine()->messenger(), "ecomate/window",
          &flutter::StandardMethodCodec::GetInstance());
  SetChildContent(flutter_controller_->view()->GetNativeWindow());

  flutter_controller_->engine()->SetNextFrameCallback([&]() {
    this->Show();
  });

  // Flutter can complete the first frame before the "show window" callback is
  // registered. The following call ensures a frame is pending to ensure the
  // window is shown. It is a no-op if the first frame hasn't completed yet.
  flutter_controller_->ForceRedraw();

  return true;
}

void FlutterWindow::OnDestroy() {
  if (flutter_controller_) {
    flutter_controller_ = nullptr;
  }

  Win32Window::OnDestroy();
}

LRESULT
FlutterWindow::MessageHandler(HWND hwnd, UINT const message,
                              WPARAM const wparam,
                              LPARAM const lparam) noexcept {
  // Give Flutter, including plugins, an opportunity to handle window messages.
  if (flutter_controller_) {
    std::optional<LRESULT> result =
        flutter_controller_->HandleTopLevelWindowProc(hwnd, message, wparam,
                                                      lparam);
    if (result) {
      return *result;
    }
  }

  switch (message) {
    case WM_FONTCHANGE:
      flutter_controller_->engine()->ReloadSystemFonts();
      break;
    case WM_CLOSE: {
      // Persist the frame on every close attempt (Build 11).
      window_frame::Save(hwnd);
      if (close_confirmed_ || !window_channel_) {
        break;
      }
      if (close_confirm_in_flight_) {
        // Second close attempt while Dart's dialog is up: force
        // close (escape hatch if Dart ever hangs).
        close_confirmed_ = true;
        break;
      }
      close_confirm_in_flight_ = true;
      try {
        // Any Dart-side failure allows the close — the user must
        // never be trapped in the app.
        window_channel_->InvokeMethod(
            "confirmClose", nullptr,
            std::make_unique<flutter::MethodResultFunctions<
                flutter::EncodableValue>>(
                [this, hwnd](const flutter::EncodableValue* result) {
                  bool allowed =
                      result != nullptr &&
                      std::holds_alternative<bool>(*result) &&
                      std::get<bool>(*result);
                  OnCloseConfirmed(hwnd, allowed);
                },
                [this, hwnd](const std::string& /*error_code*/,
                             const std::string& /*error_message*/,
                             const flutter::EncodableValue*
                             /*error_details*/) {
                  OnCloseConfirmed(hwnd, true);
                },
                [this, hwnd]() { OnCloseConfirmed(hwnd, true); }));
      } catch (...) {
        close_confirm_in_flight_ = false;
        close_confirmed_ = true;
        break;
      }
      return 0;
    }
  }

  return Win32Window::MessageHandler(hwnd, message, wparam, lparam);
}

void FlutterWindow::OnCloseConfirmed(HWND hwnd, bool allowed) {
  close_confirm_in_flight_ = false;
  if (allowed) {
    close_confirmed_ = true;
    PostMessage(hwnd, WM_CLOSE, 0, 0);
  }
}
