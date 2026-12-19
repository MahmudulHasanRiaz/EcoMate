// Cubit for the printer settings page. All printer decisions live here;
// the page only renders state and forwards intents.

import 'dart:async';

import 'package:equatable/equatable.dart';
import 'package:flutter_bloc/flutter_bloc.dart';

import '../../../core/l10n/locale_controller.dart';
import '../../../core/printing/network_printer.dart';
import '../../../core/printing/printer_service.dart';
import '../../../core/printing/printer_settings.dart';
import '../../../core/printing/sticker_printer.dart';
import '../../../core/utils/logger.dart';

class PrinterSettingsState extends Equatable {
  const PrinterSettingsState({
    this.savedPrinter,
    this.discovered = const <DiscoveredPrinter>[],
    this.isScanning = false,
    this.connectionState = PrinterConnectionState.disconnected,
    this.connectedPrinter,
    this.isBusy = false,
    this.error,
    this.notice,
  });

  /// The saved default printer, if any.
  final DiscoveredPrinter? savedPrinter;

  /// Printers found by the last BLE scan.
  final List<DiscoveredPrinter> discovered;

  final bool isScanning;

  final PrinterConnectionState connectionState;

  /// The printer currently connected, if any.
  final DiscoveredPrinter? connectedPrinter;

  /// True while connecting or printing.
  final bool isBusy;

  /// Last error message (cleared on the next successful action).
  final String? error;

  /// Transient success message (e.g. "Test page sent").
  final String? notice;

  bool get isConnected =>
      connectionState == PrinterConnectionState.connected;

  PrinterSettingsState copyWith({
    DiscoveredPrinter? savedPrinter,
    bool clearSavedPrinter = false,
    List<DiscoveredPrinter>? discovered,
    bool? isScanning,
    PrinterConnectionState? connectionState,
    DiscoveredPrinter? connectedPrinter,
    bool clearConnectedPrinter = false,
    bool? isBusy,
    String? error,
    bool clearError = false,
    String? notice,
    bool clearNotice = false,
  }) {
    return PrinterSettingsState(
      savedPrinter:
          clearSavedPrinter ? null : (savedPrinter ?? this.savedPrinter),
      discovered: discovered ?? this.discovered,
      isScanning: isScanning ?? this.isScanning,
      connectionState: connectionState ?? this.connectionState,
      connectedPrinter: clearConnectedPrinter
          ? null
          : (connectedPrinter ?? this.connectedPrinter),
      isBusy: isBusy ?? this.isBusy,
      error: clearError ? null : (error ?? this.error),
      notice: clearNotice ? null : (notice ?? this.notice),
    );
  }

  @override
  List<Object?> get props => <Object?>[
        savedPrinter,
        discovered,
        isScanning,
        connectionState,
        connectedPrinter,
        isBusy,
        error,
        notice,
      ];
}

class PrinterSettingsCubit extends Cubit<PrinterSettingsState> {
  // The public parameter names must differ from the private fields, so
  // initializing formals are impossible here.
  PrinterSettingsCubit({
    required PrinterService printerService,
    required PrinterSettingsStore settingsStore,
  })
      // ignore: prefer_initializing_formals
      : _printerService = printerService,
        // ignore: prefer_initializing_formals
        _settingsStore = settingsStore,
        super(const PrinterSettingsState()) {
    _connectionSubscription =
        _printerService.connectionState.listen(_onConnectionState);
  }

  final PrinterService _printerService;
  final PrinterSettingsStore _settingsStore;
  late final StreamSubscription<PrinterConnectionState>
      _connectionSubscription;

  /// Loads the saved default printer and, when one exists, tries to
  /// connect to it (best effort — a failure just leaves the page
  /// disconnected with the error shown).
  Future<void> load() async {
    final settings = await _settingsStore.load();
    emit(state.copyWith(
      savedPrinter: settings.defaultPrinter,
      connectionState: _printerService.state,
      connectedPrinter: _printerService.currentPrinter,
    ));
    final saved = settings.defaultPrinter;
    if (saved != null) {
      await connectTo(saved, saveAsDefault: false);
    }
  }

  /// BLE scan for nearby printers.
  Future<void> scan() async {
    if (state.isScanning) {
      return;
    }
    emit(state.copyWith(isScanning: true, clearError: true, clearNotice: true));
    try {
      final found = await _printerService.discover();
      emit(state.copyWith(discovered: found, isScanning: false));
      if (found.isEmpty) {
        emit(state.copyWith(
          error: LocaleController.instance.strings.noPrintersFoundScanAgain,
        ));
      }
    } on PrinterException catch (e) {
      emit(state.copyWith(isScanning: false, error: e.message));
    }
  }

  /// Connects to [printer] and saves it as the default printer.
  Future<void> selectPrinter(DiscoveredPrinter printer) async {
    await connectTo(printer, saveAsDefault: true);
  }

  /// Connects to [printer]; optionally also saves it as the default.
  Future<void> connectTo(
    DiscoveredPrinter printer, {
    bool saveAsDefault = true,
  }) async {
    emit(state.copyWith(
      isBusy: true,
      clearError: true,
      clearNotice: true,
    ));
    try {
      await _printerService.connect(printer);
      if (saveAsDefault) {
        await _settingsStore.saveDefaultPrinter(printer);
      }
      emit(state.copyWith(
        isBusy: false,
        savedPrinter: saveAsDefault ? printer : state.savedPrinter,
        connectedPrinter: printer,
        notice: LocaleController.instance.strings.connectedToPrinter(
          printer.name,
        ),
      ));
    } on PrinterException catch (e) {
      emit(state.copyWith(isBusy: false, error: e.message));
    }
  }

  /// Connects to the saved default printer, if one exists.
  Future<void> connectToSaved() async {
    final saved = state.savedPrinter;
    if (saved == null) {
      return;
    }
    await connectTo(saved, saveAsDefault: false);
  }

  /// Disconnects the current printer (the saved default is kept).
  Future<void> disconnect() async {
    await _printerService.disconnect();
    emit(state.copyWith(clearConnectedPrinter: true, clearNotice: true));
  }

  /// Forgets the saved default printer (and disconnects if connected).
  Future<void> clearDefault() async {
    await _printerService.disconnect();
    await _settingsStore.clearDefaultPrinter();
    emit(state.copyWith(
      clearSavedPrinter: true,
      clearConnectedPrinter: true,
      notice: LocaleController.instance.strings.savedPrinterCleared,
    ));
  }

  /// Adds a network printer from a manually entered `ip[:port]`
  /// address, connects to it, and saves it as the default.
  Future<void> addNetworkPrinter(String address) async {
    final trimmed = address.trim();
    if (trimmed.isEmpty) {
      emit(
        state.copyWith(
          error: LocaleController.instance.strings.enterPrinterIpFirst,
        ),
      );
      return;
    }
    try {
      final (host, port) = NetworkPrinterTransport.parseAddress(trimmed);
      final printer = DiscoveredPrinter(
        id: '$host:$port',
        name: host,
        type: PrinterType.network,
        address: '$host:$port',
      );
      await connectTo(printer, saveAsDefault: true);
    } on PrinterException catch (e) {
      emit(state.copyWith(error: e.message));
    }
  }

  /// Prints the test page on the connected printer.
  Future<void> printTestPage() async {
    if (!state.isConnected) {
      emit(state.copyWith(
        error: LocaleController.instance.strings.noPrinterConnectedFirst,
      ));
      return;
    }
    emit(state.copyWith(isBusy: true, clearError: true, clearNotice: true));
    try {
      await _printerService.printTestPage();
      emit(
        state.copyWith(
          isBusy: false,
          notice: LocaleController.instance.strings.testPageSent,
        ),
      );
    } on PrinterException catch (e) {
      emit(state.copyWith(
        isBusy: false,
        error: LocaleController.instance.strings.testPageRetryHint(e.message),
      ));
    }
  }

  void _onConnectionState(PrinterConnectionState next) {
    if (next == PrinterConnectionState.connected) {
      emit(state.copyWith(connectionState: next));
    } else {
      emit(state.copyWith(
        connectionState: next,
        clearConnectedPrinter: true,
      ));
    }
    Logger.debug('PrinterSettings', 'connection state: $next');
  }

  @override
  Future<void> close() async {
    await _connectionSubscription.cancel();
    return super.close();
  }
}
