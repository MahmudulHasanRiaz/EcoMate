/// Type-safe EN/BN localization (Build 11).
///
/// Every user-visible string in the app comes from [AppStrings];
/// [EnStrings] and [BnStrings] implement it, so the compiler enforces
/// completeness — a missing Bangla string is a compile error, never a
/// silent English fallback on a Bangla page (Boss rule: never mix
/// languages on one page). Parameterized strings are methods.
///
/// Exempt by design: brand names (EcoMate, Google…), order IDs, SKUs,
/// phone numbers, URLs, server-provided text (status names, customer
/// names/addresses, server error messages), log messages, and the
/// printed sticker (thermal printers have no Bengali glyphs).
///
/// Digit convention: counts, times and quantities render in Bangla
/// digits (০-৯) on Bangla pages via [numText]/[digits]; identifiers
/// (order ID, SKU, phone, IP) always stay Latin digits.
library;

import 'package:material_ui/material_ui.dart';

import 'locale_controller.dart';
import 'strings_bn.dart';
import 'strings_en.dart';

/// The two UI languages. Device locale `bn*` defaults to [bn],
/// everything else to [en]; a manual choice always wins and persists.
enum AppLanguage {
  en('en'),
  bn('bn');

  const AppLanguage(this.code);

  /// Persisted / locale code (`en`, `bn`).
  final String code;

  Locale get locale => Locale(code);

  AppStrings get strings => switch (this) {
    AppLanguage.en => const EnStrings(),
    AppLanguage.bn => const BnStrings(),
  };

  static AppLanguage? fromCode(String? code) => switch (code) {
    'en' => AppLanguage.en,
    'bn' => AppLanguage.bn,
    _ => null,
  };

  /// Default for a device locale: Bangla devices get Bangla.
  static AppLanguage fromDeviceLocale(Locale? locale) =>
      locale?.languageCode == 'bn' ? AppLanguage.bn : AppLanguage.en;
}

abstract class AppStrings {
  const AppStrings();

  AppLanguage get language;

  /// Localize the digits of a count/quantity/time fragment.
  /// Identifiers must NOT pass through here.
  String digits(String value) {
    if (language != AppLanguage.bn) return value;
    const bnDigits = '০১২৩৪৫৬৭৮৯';
    return value.replaceAllMapped(
      RegExp(r'[0-9]'),
      (match) => bnDigits[int.parse(match.group(0)!)],
    );
  }

  String numText(int value) => digits('$value');

  // ---- Common -------------------------------------------------------
  String get cancel;
  String get close;
  String get retry;
  String get refresh;
  String get stay;
  String get leave;
  String get dismiss;
  String get settings;
  String get help;
  String get loading;
  String get orDivider;
  String get unknownError;

  // ---- Shell / modules / sections -----------------------------------
  String moduleTitle(String moduleId, String fallback);
  String sectionTitle(String sectionId, String fallback);
  String moduleNotAvailable(String module);
  String get pageNotFound;
  String get pageNotFoundMessage;
  String get goToApp;
  String get noAccess;
  String get serverUnavailable;
  String get noAccessMessage;
  String get couldNotVerifyAccess;
  String get accessNetworkError;
  String get accessTimeoutError;
  String accessServerError(int status);
  String get accessForbiddenError;
  String accessNoModuleFeature(String module);
  String accessNoPermission(String module);
  String get checkingAccess;
  String get settingUpOrganization;
  String get diagnosticLabel;
  String get switchOrganization;
  String get organizationLabel;
  String get signOut;
  String get signOutTitle;
  String get signOutMessage;
  String get updateAvailable;
  String get updateNow;
  String get checkForUpdate;
  String get upToDate;
  String get updateCheckFailed;
  String get downloadingUpdate;
  String updateReady(String app);
  String get pickOrderFromQueue;
  String get pickOrderFromQueueHint;
  String leaveWithoutPackingTitle();
  String leaveWithoutPackingBody(int verified, int total);

  // ---- Auth ----------------------------------------------------------
  String get email;
  String get password;
  String get newPassword;
  String get continueLabel;
  String get signIn;
  String get useEmailCodeInstead;
  String get forgotPassword;
  String get changeEmail;
  String get sendCode;
  String get backToSignIn;
  String get termsNotice;
  String get enterValidEmail;
  String get enterYourPassword;
  String get newPasswordTooShort;
  String continueWith(String provider);
  String get enterCode;
  String get resetPassword;
  String codeSentTo(String email);
  String get code;
  String get verify;
  String resendCodeIn(int seconds);
  String get resendCode;
  String get enterSixDigitCode;
  String get passwordChanged;
  String get newCodeSent;
  String get chooseYourOrganization;
  String get couldNotLoadOrganizations;
  String get noOrganizationAssigned;
  String get couldNotLoadSession;
  String get socialSignInFailed;
  String get socialAccountNotLinked;
  String get twoFactorRequired;

  // ---- API / generic errors ------------------------------------------
  String get sessionExpired;
  String get invalidEmailOrPassword;
  String get noAccessError;
  String get conflictError;
  String get invalidInput;
  String get notFoundError;
  String get serverError;
  String get offlineError;
  String get requestTimedOut;
  String unexpectedResponse(String uri);
  String get invalidServerResponse;
  String requestFailed(int status);
  String get noActiveOrganization;
  String get offlineCannotOpenOrder;
  String get queuedWorkWaitingSync;

  // ---- Home ----------------------------------------------------------
  String get scanSticker;
  String get printerConnected;
  String get noPrinterConnected;
  String get connectedPrinter;
  String get connectPrinterHint;
  String queueCountTitle(int total);
  String get seeAll;
  String get queueEmpty;
  String get modules;
  String get packed;
  String get held;
  String get queue;
  String get assignedToMe;
  String itemsCount(int count);
  String customerItemsLine(String customerName, int count);

  // ---- Queue ----------------------------------------------------------
  String get packing;
  String get printerSettings;
  String get scan;
  String get typeOrderIdHint;
  String orderNotFound(String code);
  String orderAlreadyPacked(String code);
  String showingOf(int shown, int total);
  String get printStickers;
  String get done;
  String noOrdersMatch(String search);
  String beingPackedBy(String packerName);
  String printedStickers(int printed);
  String printedStickersPartial(int printed, int total, int failed);
  String get printing;
  String printStickersCount(int count);

  // ---- History --------------------------------------------------------
  String get history;
  String get myHold;
  String get noPackedOrders;
  String get noHeldOrders;

  // ---- Order ----------------------------------------------------------
  String get closeOrder;
  String get reprintSticker;
  String get reprint;
  String verifiedOf(int verified, int total);
  String qtyOf(int verified, int quantity);
  String get strictScan;
  String get manual;
  String get hold;
  String get pack;
  String skuLine(String sku);
  String verificationModeSet(bool strict);
  String wrongProductSku(String code);
  String get scannedProductNotOnOrder;
  String productAlreadyVerified(String productName);
  String verifiedProduct(String productName);
  String verifiedProductPendingSync(String productName);
  String get strictScanTapBlocked;
  String get packedOfflinePendingSync;
  String get packedPrintFromSettings;
  String packedOrder(String displayId);
  String get stickerReprinted;
  String get holdOfflinePendingSync;
  String get orderPlacedOnHold;
  String packedScanNext(String displayId);
  String get scanStickerHint;
  String putOnHoldTitle(String displayId);
  String get selectReason;
  String get notesOptional;
  String get notesHint;
  String get confirmHold;

  /// Display label for a server-validated hold reason value. The value
  /// sent to the backend stays the exact English string.
  String holdReasonLabel(String reason);

  // ---- Scan view --------------------------------------------------------
  String get typeSkuManually;
  String get typeOrderIdManually;
  String get cameraOffTypeCode;
  String get torchOn;
  String get torchOff;
  String get pointCameraAtProduct;
  String get pointCameraAtSticker;
  String get cameraBlocked;
  String get cameraPermissionHelp;
  String get cameraStartFailedHelp;

  // ---- Sync / stale / conflicts -----------------------------------------
  String staleCachedData(String? time);
  String get sessionExpiredSync;
  String changesPendingSync(int count);
  String changesCouldNotSync(int count);
  String conflictsNeedReview(int count);
  String get review;
  String get syncing;
  String get syncNow;
  String get sync;
  String get allChangesSynced;
  String get reviewSyncConflicts;
  String get syncConflicts;
  String get noConflictsLeft;
  String conflictEntryTitle(String kindLabel, String orderId);
  String get discard;
  String mutationKindLabel(String kind);
  String get queuedScanMismatch;
  String unknownQueuedAction(String kind);

  // ---- More / language ----------------------------------------------------
  String get more;
  String get languageTitle;
  String get languageEnglish;
  String get languageBangla;

  // ---- Close-with-pending-sync (desktop) ----------------------------------
  String get closePendingTitle;
  String closePendingBody(int pending, int conflicts);
  String get closeAnyway;
  String get keepAppOpen;

  // ---- Printer settings -----------------------------------------------------
  String get discoveredPrinters;
  String get noPrintersFoundYet;
  String get scanForPrinters;
  String get bluetoothPrinters;
  String get windowsBluetoothUnavailable;
  String get networkPrinterWifi;
  String get addAndConnect;
  String get printTestPage;
  String get savedPrinter;
  String get noPrinterSaved;
  String get connect;
  String get disconnect;
  String get forget;
  String get bluetoothLe;
  String get bluetoothClassic;
  String get wifi;
  String get connected;
  String get connecting;
  String get errorLabel;
  String get disconnected;
  String get iosClassicNote;
  String get noPrintersFoundScanAgain;
  String connectedToPrinter(String name);
  String get savedPrinterCleared;
  String get enterPrinterIpFirst;
  String get noPrinterConnectedFirst;
  String get testPageSent;
  String testPageRetryHint(String error);

  // ---- Printer transport errors (surfaced in settings) ----------------------
  String printerDiscoveryFailed(String detail);
  String couldNotConnectPrinter(String name, String detail);
  String get noPrinterConnectedPickFirst;
  String bluetoothScanFailed(String detail);
  String blePrinterName(String id);
  String get bleTransportMismatch;
  String couldNotReadPrinterServices(String detail);
  String get printerNoWritableCharacteristic;
  String get blePrinterNotConnected;
  String bleWriteFailed(String detail);
  String get networkTransportMismatch;
  String couldNotConnectAddress(String address, String detail);
  String get printerAddressEmpty;
  String get printerPortNotNumber;
  String get printerAddressInvalid;
  String networkPrinterNotConnected(String? hostPort);
  String get networkPrinterTimeout;
  String get wifiPrintingNotOnWeb;
  String networkWriteFailed(String detail);
  String get classicTransportMismatch;
  String get classicNotSupportedDevice;
  String get classicNotSetUp;
  String couldNotConnectClassic(String address, String detail);
  String get classicPrinterNotConnected;
  String classicWriteFailed(String detail);
  String couldNotReachPrinter(String hostPort, String detail);

  // ---- Inbox (Unified Inbox module) ----------------------------------
  String get inboxTitle;
  String get inboxFolderAll;
  String get inboxFolderUnread;
  String get inboxFolderMine;
  String get inboxFolderUnassigned;
  String get inboxFolderWaiting;
  String get inboxSearchHint;
  String get inboxAssignToMe;
  String get inboxResolve;
  String get inboxResolved;
  String get inboxAssigned;
  String get inboxTyping;
  String get inboxComposerHint;
  String get inboxSavedReplies;
  String get inboxAttach;
  String get inboxAttachCatalog;
  String get inboxAttachImage;
  String get inboxCreateOrder;
  String get inboxStepProducts;
  String get inboxStepCheckout;
  String get inboxDiscardDraft;
  String get inboxDraftRestored;
  String get inboxDeliverToOther;
  String get inboxRecipientName;
  String get inboxRecipientPhone;
  String get inboxRecipientAddress;
  String get inboxSavedNames;
  String get inboxSavedPhones;
  String get inboxSavedAddresses;
  String get inboxRecentOrders;
  String get inboxSeeAll;
  String get inboxShowLess;
  String get inboxSuccessRatio;
  String get inboxCourierHistory;
  String get inboxSendTracking;
  String get inboxChooseDispatch;
  String get inboxTrackingSent;
  String get inboxScanBarcode;
  String get inboxSubtotal;
  String get inboxBack;
  String get inboxNoCourierHistory;
  String get inboxDelivered;
  String get inboxCancelled;
  String get inboxCustomer;
  String get inboxAccounts;
  String get inboxThisChat;
  String get inboxNotLinked;
  String get inboxLinkCustomer;
  String get inboxLinkAnotherAccount;
  String get inboxUnlinkAccount;
  String get inboxNewCustomer;
  String get inboxCustomerName;
  String get inboxCustomerPhoneRequired;
  String get inboxCreateCustomer;
  String get inboxCustomerCreatedDone;
  String get inboxLinkSearchHint;
  String get inboxLinkedDone;
  String get inboxUnlinkedDone;
  String get inboxReturned;
  String get inboxOrders;
  String get inboxTotalSpent;
  String get inboxLastOrder;
  String get inboxTags;
  String get inboxNote;
  String get inboxAddNoteHint;
  String get inboxAssignee;
  String get inboxUnassignedLabel;
  String get inboxSelectConversation;
  String get inboxEmptyFolder;
  String get inboxJumpToLatest;
  String get inboxToday;
  String get inboxUnknownCustomer;
  String get inboxNoMessages;
  String get inboxUndo;
  String get inboxFilters;
  String get inboxClearAll;
  String get inboxAllChannels;
  String get inboxAccount;
  String get inboxStatusLabel;
  String get inboxSortLabel;
  String get inboxNewest;
  String get inboxOldest;
  String get inboxWaitingLongest;
  String get inboxMostUnread;
  String get inboxAnyone;
  String get inboxAnyTag;
  String get inboxActivityFrom;
  String get inboxActivityTo;
  String get inboxKnownCustomer;
  String get inboxHasOrders;
  String get inboxNoOrders;
  String get inboxUnreadOnly;
  String get inboxOpen;
  String get inboxPending;
  String get inboxAnyCustomer;
  String get inboxAnyOrders;
  String get inboxVoiceMessage;
  String get inboxPhoto;
  String get inboxSelected;
  String get inboxBulkAssign;
  String get inboxBulkTag;
  String get inboxPriorityHigh;
  String get inboxPriorityUrgent;
  String get inboxSeedNotice;
  String get inboxRetry;
  String get inboxLoadOlder;
  String get inboxOfflineStale;
  String get inboxLoadFailed;
  String get inboxSendFailed;
  String get inboxSendStuck;
  String get inboxWindowHumanAgent;
  String get inboxWindowClosed;
  String get inboxWindowTemplate;
  String get inboxVoiceFormatUnsupported;
  String get inboxLive;
  String get inboxAllPlatforms;
  String get attendanceTitle;
  String get attendanceCheckIn;
  String get attendanceCheckOut;
  String get attendanceBreak;
  String get attendanceResume;
  String get attendanceOnBreak;
  String get attendanceCheckedOut;
  String get attendanceWorked;
  String get attendanceFailed;
  String get inboxOffline;
  String get inboxInternalNote;
  String get inboxDeletedMessage;
  String get inboxAddTag;
  String get inboxAttachFile;
  String get inboxUploading;
  String get inboxUploadFailed;
  String get inboxRecording;
  String get inboxSendVoice;
  String get inboxPauseRecording;
  String get inboxResumeRecording;
  String get inboxPlayPreview;
  String get inboxPausePreview;
  String get inboxDeleteRecording;
  String get inboxSendingMessage;
  String get inboxMicDenied;
  String get themeModeLabel;
  String get themeSystem;
  String get themeLight;
  String get themeDark;
  String get inboxMicRationale;
  String get inboxMicOpenSettings;
  String get inboxMicAllow;
  String get inboxVoiceFailed;
  String get inboxVoiceActionFailed;
  String get inboxRetryUnavailable;
  String get inboxSearchOptions;
  String get inboxReply;
  String get inboxCopy;
  String get inboxCancelReply;
  String get inboxGallery;
  String get inboxCamera;
  String get inboxCaptionHint;
  String get inboxPhotosRationale;
  String get inboxSearchProducts;
  String get inboxNoProducts;
  String get inboxProductsFailed;
  String get inboxPhone;
  String get inboxAddress;
  String get inboxShippingCharge;
  String get inboxTotal;
  String get inboxOrderCreated;
  String get inboxOrderFailed;
  String get inboxAddProduct;
  String get inboxQuantity;
  String get inboxFile;
  String get inboxVideo;
  String get inboxChatMedia;
  String get inboxAllMedia;
  String get inboxNoMedia;
  String get inboxLinkCopied;
  String get inboxViewOnly;
  String get inboxOpenFailed;
  String get inboxVideoFailed;
  String get inboxOpenExternally;
  String inboxOrderCreatedId(String id);
  String inboxWaitingMinutes(int minutes);
  String inboxWaitingHours(int hours);

  // ---- Staff performance --------------------------------------------------
  String get staffPerfTitle;
  String get staffPerfMyTitle;
  String get staffPerfMyNoActivity;
  String get staffPerf7Days;
  String get staffPerf30Days;
  String get staffPerfThisMonth;
  String get staffPerfHandled;
  String get staffPerfConversationsHandled;
  String get staffPerfReplies;
  String get staffPerfFirstReply;
  String get staffPerfHandlingTime;
  String get staffPerfWaitingNow;
  String get staffPerfLongestWaiting;
  String get staffPerfNoActivity;
  String get staffPerfShowMore;
  String get staffPerfAvgReply;
  String get inboxResponseExperience;
  String get staffPerfFastestReply;
  String get staffPerfSlowestReply;
  String get staffPerfReplyTime;
  String get staffPerfMedian;
  String get staffPerfSlaBreach;
  String get staffPerfBusinessHours;

  // ---- Help -----------------------------------------------------------------
  String get helpPrintingTitle;
  String get helpIosTitle;
  String get helpIosBody;
  String get helpAndroidTitle;
  String get helpAndroidBody;
  String get helpConnectTitle;
  String get helpConnectBody;
  String get helpReprintTitle;
  String get helpReprintBody;
  String get helpDesktopTitle;
  String get helpDesktopBody;

  // ---- Startup error ----------------------------------------------------------
  String get couldNotStart;
  String get couldNotStartHint;
}

/// Provides the active [AppStrings] to the tree. The App rebuilds this
/// on language change, so switching is instant with no restart.
class StringsScope extends InheritedWidget {
  const StringsScope({super.key, required this.strings, required super.child});

  final AppStrings strings;

  @override
  bool updateShouldNotify(StringsScope oldWidget) =>
      oldWidget.strings.language != strings.language;
}

extension StringsContext on BuildContext {
  /// Active strings. Falls back to the [LocaleController] current
  /// language when no scope is above (widget tests pump pages bare).
  AppStrings get strings =>
      dependOnInheritedWidgetOfExactType<StringsScope>()?.strings ??
      LocaleController.instance.strings;
}
