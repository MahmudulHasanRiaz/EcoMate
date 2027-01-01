/// English strings — the original Build 10 copy, verbatim.
library;

import 'app_strings.dart';

class EnStrings extends AppStrings {
  const EnStrings();

  @override
  AppLanguage get language => AppLanguage.en;

  @override
  String get cancel => 'Cancel';
  @override
  String get close => 'Close';
  @override
  String get retry => 'Retry';
  @override
  String get refresh => 'Refresh';
  @override
  String get stay => 'Stay';
  @override
  String get leave => 'Leave';
  @override
  String get dismiss => 'Dismiss';
  @override
  String get settings => 'Settings';
  @override
  String get help => 'Help';
  @override
  String get loading => 'Loading';
  @override
  String get orDivider => 'or';
  @override
  String get unknownError => 'Unknown error';

  @override
  String moduleTitle(String moduleId, String fallback) => switch (moduleId) {
    'packing' => 'Packing',
    'orders' => 'Orders',
    'pos' => 'POS',
    'inbox' => 'Inbox',
    _ => fallback,
  };

  @override
  String sectionTitle(String sectionId, String fallback) => switch (sectionId) {
    'home' => 'Home',
    'queue' => 'Queue',
    'my-hold' => 'My Hold',
    'done' => 'Done',
    'more' => 'More',
    _ => fallback,
  };

  @override
  String moduleNotAvailable(String module) =>
      '$module is not available in this app yet. '
      'Use the web admin for $module until the app module is released.';
  @override
  String get pageNotFound => 'Page not found';
  @override
  String get pageNotFoundMessage =>
      'This link does not open anything in the app.';
  @override
  String get goToApp => 'Go to the app';
  @override
  String get noAccess => 'No access';
  @override
  String get serverUnavailable => 'Server unavailable';
  @override
  String get noAccessMessage =>
      'Your account cannot use this app for this organization. '
      'Ask the organization owner for access, or switch organization.';
  @override
  String get couldNotVerifyAccess =>
      'Could not verify your access. Please try again.';
  @override
  String get accessNetworkError =>
      'Could not reach the server. Check your connection and try again.';
  @override
  String get accessTimeoutError =>
      'The server took too long to respond. Please try again.';
  @override
  String accessServerError(int status) =>
      'The server returned an error ($status). Please try again later.';
  @override
  String get accessForbiddenError =>
      'The server refused access for this organization. '
      'Ask the organization owner to check your access.';
  @override
  String accessNoModuleFeature(String module) =>
      "This organization's package does not include $module.";
  @override
  String accessNoPermission(String module) =>
      'You do not have permission to use $module in this organization. '
      'Ask the organization owner for access.';
  @override
  String get checkingAccess => 'Checking your access…';
  @override
  String get settingUpOrganization => 'Setting up your organization…';
  @override
  String get diagnosticLabel => 'Diagnostic';
  @override
  String get switchOrganization => 'Switch organization';
  @override
  String get organizationLabel => 'Organization';
  @override
  String get signOut => 'Sign out';
  @override
  String get signOutTitle => 'Sign out?';
  @override
  String get signOutMessage => 'You will need to sign in again to pack orders.';
  @override
  String get updateAvailable => 'Update available';
  @override
  String get updateNow => 'Update';
  @override
  String get checkForUpdate => 'Check for update';
  @override
  String get upToDate => 'You are up to date';
  @override
  String get updateCheckFailed => 'Could not check for update';
  @override
  String get downloadingUpdate => 'Downloading update…';
  @override
  String updateReady(String app) => 'New $app is ready';
  @override
  String get pickOrderFromQueue => 'Pick an order from the queue';
  @override
  String get pickOrderFromQueueHint =>
      'The order opens here — the list stays put.';
  @override
  String leaveWithoutPackingTitle() => 'Leave without packing?';
  @override
  String leaveWithoutPackingBody(int verified, int total) =>
      'You have verified $verified of $total items. '
      'Leaving releases the lock and discards this progress.';

  @override
  String get email => 'Email';
  @override
  String get password => 'Password';
  @override
  String get newPassword => 'New password';
  @override
  String get continueLabel => 'Continue';
  @override
  String get signIn => 'Sign in';
  @override
  String get useEmailCodeInstead => 'Use email code instead';
  @override
  String get forgotPassword => 'Forgot password?';
  @override
  String get changeEmail => 'Change email';
  @override
  String get sendCode => 'Send code';
  @override
  String get backToSignIn => 'Back to sign in';
  @override
  String get termsNotice =>
      'By continuing you agree to our Terms of Service and Privacy Policy.';
  @override
  String get enterValidEmail => 'Enter a valid email address.';
  @override
  String get enterYourPassword => 'Enter your password.';
  @override
  String get newPasswordTooShort =>
      'New password must be at least 8 characters.';
  @override
  String continueWith(String provider) => 'Continue with $provider';
  @override
  String get enterCode => 'Enter code';
  @override
  String get resetPassword => 'Reset password';
  @override
  String codeSentTo(String email) => 'We sent a 6-digit code to $email.';
  @override
  String get code => 'Code';
  @override
  String get verify => 'Verify';
  @override
  String resendCodeIn(int seconds) => 'Resend code in ${seconds}s';
  @override
  String get resendCode => 'Resend code';
  @override
  String get enterSixDigitCode => 'Enter the 6-digit code.';
  @override
  String get passwordChanged =>
      'Password changed. Sign in with the new password.';
  @override
  String get newCodeSent => 'A new code was sent.';
  @override
  String get chooseYourOrganization => 'Choose your organization';
  @override
  String get couldNotLoadOrganizations => 'Could not load your organizations.';
  @override
  String get noOrganizationAssigned =>
      'No organization is assigned to this account yet.';
  @override
  String get couldNotLoadSession =>
      'Could not load your session. Please sign in again.';
  @override
  String get socialSignInFailed => 'Social sign-in failed. Please try again.';
  @override
  String get socialAccountNotLinked =>
      'That social account uses a different email than your EcoMate account. Sign in with the social account for your EcoMate email, or use your password.';
  @override
  String get twoFactorRequired =>
      'Two-factor authentication is required for this account.';

  @override
  String get sessionExpired => 'Session expired. Please sign in again.';
  @override
  String get invalidEmailOrPassword => 'Invalid email or password.';
  @override
  String get noAccessError => 'You do not have access.';
  @override
  String get conflictError => 'Conflict.';
  @override
  String get invalidInput => 'Invalid input.';
  @override
  String get notFoundError => 'Not found.';
  @override
  String get serverError => 'Server error. Please try again.';
  @override
  String get offlineError => 'You are offline.';
  @override
  String get requestTimedOut =>
      'Request timed out. Check your connection and try again.';
  @override
  String unexpectedResponse(String uri) => 'Unexpected response from $uri.';
  @override
  String get invalidServerResponse => 'Invalid response from server.';
  @override
  String requestFailed(int status) => 'Request failed ($status).';
  @override
  String get noActiveOrganization =>
      'No active organization selected. Pick an organization first.';
  @override
  String get offlineCannotOpenOrder =>
      'You are offline. This order cannot be locked or opened until '
      'the connection returns.';
  @override
  String get queuedWorkWaitingSync =>
      'Queued work for this order is still waiting to sync.';

  @override
  String get scanSticker => 'Scan sticker';
  @override
  String get printerConnected => 'Printer connected';
  @override
  String get noPrinterConnected => 'No printer connected';
  @override
  String get connectedPrinter => 'Connected printer';
  @override
  String get connectPrinterHint => 'Connect a printer to print stickers.';
  @override
  String queueCountTitle(int total) => 'Queue ($total)';
  @override
  String get seeAll => 'See all';
  @override
  String get queueEmpty => 'Queue is empty.';
  @override
  String get modules => 'Modules';
  @override
  String get packed => 'Packed';
  @override
  String get held => 'Held';
  @override
  String get queue => 'Queue';
  @override
  String get assignedToMe => 'Assigned to me';
  @override
  String itemsCount(int count) => '$count item${count == 1 ? '' : 's'}';
  @override
  String customerItemsLine(String customerName, int count) =>
      '$customerName · ${itemsCount(count)}';

  @override
  String get packing => 'Packing';
  @override
  String get printerSettings => 'Printer settings';
  @override
  String get scan => 'Scan';
  @override
  String get typeOrderIdHint => 'Type order ID (e.g. ORD-261129-0001)';
  @override
  String orderNotFound(String code) => 'Order $code not found.';
  @override
  String orderAlreadyPacked(String code) => 'Order $code is already packed.';
  @override
  String showingOf(int shown, int total) => 'Showing $shown of $total';
  @override
  String get printStickers => 'Print stickers';
  @override
  String get done => 'Done';
  @override
  String noOrdersMatch(String search) => 'No orders match "$search".';
  @override
  String beingPackedBy(String packerName) => 'Being packed by $packerName';
  @override
  String printedStickers(int printed) =>
      'Printed $printed sticker${printed == 1 ? '' : 's'}.';
  @override
  String printedStickersPartial(int printed, int total, int failed) =>
      'Printed $printed of $total stickers — '
      '$failed failed. Check the printer and try again.';
  @override
  String get printing => 'Printing…';
  @override
  String printStickersCount(int count) =>
      'Print $count sticker${count == 1 ? '' : 's'}';

  @override
  String get history => 'History';
  @override
  String get myHold => 'My Hold';
  @override
  String get noPackedOrders => 'No packed orders yet.';
  @override
  String get noHeldOrders => 'No held orders.';

  @override
  String get closeOrder => 'Close';
  @override
  String get reprintSticker => 'Reprint sticker';
  @override
  String get reprint => 'Reprint';
  @override
  String verifiedOf(int verified, int total) => '$verified/$total verified';
  @override
  String qtyOf(int verified, int quantity) => '$verified/$quantity';
  @override
  String get strictScan => 'Strict Scan';
  @override
  String get manual => 'Manual';
  @override
  String get hold => 'Hold';
  @override
  String get pack => 'Pack';
  @override
  String skuLine(String sku) => 'SKU: $sku';
  @override
  String verificationModeSet(bool strict) =>
      'Verification mode set to: ${strict ? 'Strict Scan' : 'Manual'}';
  @override
  String wrongProductSku(String code) =>
      'Wrong Product! SKU "$code" does not belong to this order!';
  @override
  String get scannedProductNotOnOrder =>
      'Scanned product is not on this order.';
  @override
  String productAlreadyVerified(String productName) =>
      'Product "$productName" is already fully verified.';
  @override
  String verifiedProduct(String productName) => 'Verified $productName';
  @override
  String verifiedProductPendingSync(String productName) =>
      'Verified $productName — pending sync';
  @override
  String get strictScanTapBlocked =>
      'Strict Scan Mode is enabled. Scan the product barcode/SKU to verify.';
  @override
  String get packedOfflinePendingSync => 'Packed offline — pending sync';
  @override
  String get packedPrintFromSettings => 'Packed — print from Printer settings';
  @override
  String packedOrder(String displayId) => 'Packed $displayId';
  @override
  String get stickerReprinted => 'Sticker reprinted.';
  @override
  String get holdOfflinePendingSync => 'Placed on hold offline — pending sync';
  @override
  String get orderPlacedOnHold => 'Order placed on hold.';
  @override
  String packedScanNext(String displayId) =>
      'Packed $displayId — scan the next sticker.';
  @override
  String get scanStickerHint =>
      'Scan a sticker to open its order. The camera stays '
      'open — scan the next sticker right after packing.';
  @override
  String putOnHoldTitle(String displayId) => 'Put $displayId on hold';
  @override
  String get selectReason => 'Select Reason *';
  @override
  String get notesOptional => 'Notes (optional)';
  @override
  String get notesHint => 'Provide context or details about the issue...';
  @override
  String get confirmHold => 'Confirm Hold';
  @override
  String holdReasonLabel(String reason) => reason;

  @override
  String get typeSkuManually => 'Type SKU manually';
  @override
  String get typeOrderIdManually => 'Type order ID manually';
  @override
  String get cameraOffTypeCode => 'Camera off — type the code below';
  @override
  String get torchOn => 'Turn torch on';
  @override
  String get torchOff => 'Turn torch off';
  @override
  String get pointCameraAtProduct => 'Point the camera at a product barcode';
  @override
  String get pointCameraAtSticker => 'Point the camera at an order sticker';
  @override
  String get cameraBlocked => 'Camera blocked';
  @override
  String get cameraPermissionHelp =>
      'Allow camera access to scan: open Settings, go to Apps, '
      'tap EcoMate, open Permissions, then turn on Camera. '
      'You can type the code below until then.';
  @override
  String get cameraStartFailedHelp =>
      'The camera could not be started. Check that no other app '
      'is using it, then try again — or type the code below.';

  @override
  String staleCachedData(String? time) =>
      'Offline — showing cached data${time == null ? '' : ' from $time'}. '
      'It may not be up to date.';
  @override
  String get sessionExpiredSync =>
      'Session expired — sign in again to sync queued work.';
  @override
  String changesPendingSync(int count) =>
      '$count change${count == 1 ? '' : 's'} pending sync.';
  @override
  String changesCouldNotSync(int count) =>
      '$count change${count == 1 ? '' : 's'} could not sync.';
  @override
  String conflictsNeedReview(int count) =>
      '$count conflict${count == 1 ? '' : 's'} need review.';
  @override
  String get review => 'Review';
  @override
  String get syncing => 'Syncing…';
  @override
  String get syncNow => 'Sync now';
  @override
  String get sync => 'Sync';
  @override
  String get allChangesSynced => 'All changes synced';
  @override
  String get reviewSyncConflicts => 'Review sync conflicts';
  @override
  String get syncConflicts => 'Sync conflicts';
  @override
  String get noConflictsLeft => 'No conflicts left.';
  @override
  String conflictEntryTitle(String kindLabel, String orderId) =>
      '$kindLabel — order $orderId';
  @override
  String get discard => 'Discard';
  @override
  String mutationKindLabel(String kind) => switch (kind) {
    'pack' => 'Pack',
    'hold' => 'Hold',
    'scan' => 'Scan',
    _ => kind,
  };
  @override
  String get queuedScanMismatch =>
      'Queued scan did not match this order on the server.';
  @override
  String unknownQueuedAction(String kind) => 'Unknown queued action: $kind';

  @override
  String get more => 'More';
  @override
  String get languageTitle => 'Language';
  @override
  String get languageEnglish => 'English';
  @override
  String get languageBangla => 'বাংলা';

  @override
  String get closePendingTitle => 'Close with work pending sync?';
  @override
  String closePendingBody(int pending, int conflicts) {
    final parts = <String>[
      if (pending > 0) '$pending change${pending == 1 ? '' : 's'} pending sync',
      if (conflicts > 0)
        '$conflicts conflict${conflicts == 1 ? '' : 's'} need review',
    ];
    return '${parts.join(' and ')}. Your work is saved on this '
        'device and will sync next time you open the app.';
  }

  @override
  String get closeAnyway => 'Close anyway';
  @override
  String get keepAppOpen => 'Keep app open';

  @override
  String get discoveredPrinters => 'Discovered printers';
  @override
  String get noPrintersFoundYet =>
      'No printers found yet. Tap "Scan for printers".';
  @override
  String get scanForPrinters => 'Scan for printers';
  @override
  String get bluetoothPrinters => 'Bluetooth printers';
  @override
  String get windowsBluetoothUnavailable =>
      'Bluetooth printer discovery is not available on '
      'Windows in this app. Use a network (Wi-Fi/Ethernet) '
      'printer below.';
  @override
  String get networkPrinterWifi => 'Network printer (Wi-Fi)';
  @override
  String get addAndConnect => 'Add & connect';
  @override
  String get printTestPage => 'Print test page';
  @override
  String get savedPrinter => 'Saved printer';
  @override
  String get noPrinterSaved => 'No printer saved yet.';
  @override
  String get connect => 'Connect';
  @override
  String get disconnect => 'Disconnect';
  @override
  String get forget => 'Forget';
  @override
  String get bluetoothLe => 'Bluetooth LE';
  @override
  String get bluetoothClassic => 'Bluetooth Classic';
  @override
  String get wifi => 'Wi-Fi';
  @override
  String get connected => 'Connected';
  @override
  String get connecting => 'Connecting…';
  @override
  String get errorLabel => 'Error';
  @override
  String get disconnected => 'Disconnected';
  @override
  String get iosClassicNote =>
      'Note: Bluetooth Classic printers do not work on iOS — Apple '
      'only allows BLE or MFi-certified printers. Use a BLE or Wi-Fi '
      'printer on this device.';
  @override
  String get noPrintersFoundScanAgain =>
      'No printers found. Make sure the printer is on and '
      'in pairing mode, then scan again.';
  @override
  String connectedToPrinter(String name) => 'Connected to $name.';
  @override
  String get savedPrinterCleared => 'Saved printer cleared.';
  @override
  String get enterPrinterIpFirst => 'Enter the printer IP address first.';
  @override
  String get noPrinterConnectedFirst =>
      'No printer connected. Connect a printer first.';
  @override
  String get testPageSent => 'Test page sent.';
  @override
  String testPageRetryHint(String error) =>
      '$error Tap "Print test page" to try again.';

  @override
  String printerDiscoveryFailed(String detail) =>
      'Printer discovery failed: $detail';
  @override
  String couldNotConnectPrinter(String name, String detail) =>
      'Could not connect to $name: $detail';
  @override
  String get noPrinterConnectedPickFirst =>
      'No printer connected. Pick a printer in Printer settings first.';
  @override
  String bluetoothScanFailed(String detail) => 'Bluetooth scan failed: $detail';
  @override
  String blePrinterName(String id) => 'BLE Printer ($id)';
  @override
  String get bleTransportMismatch =>
      'BLE transport cannot connect to a non-BLE printer.';
  @override
  String couldNotReadPrinterServices(String detail) =>
      'Could not read printer services: $detail';
  @override
  String get printerNoWritableCharacteristic =>
      'Printer has no writable Bluetooth characteristic. '
      'This printer model may need its own SDK.';
  @override
  String get blePrinterNotConnected =>
      'BLE printer is not connected. Reconnect and try again.';
  @override
  String bleWriteFailed(String detail) => 'BLE write failed: $detail';
  @override
  String get networkTransportMismatch =>
      'Network transport cannot connect to a non-network printer.';
  @override
  String couldNotConnectAddress(String address, String detail) =>
      'Could not connect to $address: $detail';
  @override
  String get printerAddressEmpty =>
      'Printer address is empty. Enter an IP like 192.168.1.50.';
  @override
  String get printerPortNotNumber =>
      'Printer port must be a number, e.g. 192.168.1.50:9100.';
  @override
  String get printerAddressInvalid =>
      'Printer address must be an IP like 192.168.1.50 or 192.168.1.50:9100.';
  @override
  String networkPrinterNotConnected(String? hostPort) =>
      'Network printer is not connected'
      '${hostPort == null ? '' : ' ($hostPort)'}. '
      'Reconnect and try again.';
  @override
  String get networkPrinterTimeout =>
      'Network printer did not accept the print in time. '
      'Check it is on and reconnect.';
  @override
  String get wifiPrintingNotOnWeb =>
      'Wi-Fi printing is not available on web. '
      'Use the Android or iOS app.';
  @override
  String networkWriteFailed(String detail) => 'Network write failed: $detail';
  @override
  String get classicTransportMismatch =>
      'Classic transport cannot connect to a non-Classic printer.';
  @override
  String get classicNotSupportedDevice =>
      'Bluetooth Classic printers are not supported on this device. '
      'Use a BLE or Wi-Fi/network printer instead.';
  @override
  String get classicNotSetUp =>
      'Bluetooth Classic is not set up yet on this build: the Android '
      'native side (MethodChannel com.ecomate.packing/classic_bt) is '
      'missing. Use a BLE or Wi-Fi printer for now.';
  @override
  String couldNotConnectClassic(String address, String detail) =>
      'Could not connect to Classic printer $address: $detail';
  @override
  String get classicPrinterNotConnected =>
      'Classic printer is not connected. Reconnect and try again.';
  @override
  String classicWriteFailed(String detail) => 'Classic write failed: $detail';
  @override
  String couldNotReachPrinter(String hostPort, String detail) =>
      'Could not reach $hostPort ($detail). '
      'Check the printer is on and on the same network.';

  // ---- Inbox ---------------------------------------------------------
  @override
  String get inboxTitle => 'Inbox';
  @override
  String get inboxFolderAll => 'All';
  @override
  String get inboxFolderUnread => 'Unread';
  @override
  String get inboxFolderMine => 'Mine';
  @override
  String get inboxFolderUnassigned => 'Unassigned';
  @override
  String get inboxFolderWaiting => 'Waiting';
  @override
  String get inboxSearchHint => 'Search name, phone, email, ID';
  @override
  String get inboxAssignToMe => 'Assign to me';
  @override
  String get inboxResolve => 'Resolve';
  @override
  String get inboxResolved => 'Resolved';
  @override
  String get inboxAssigned => 'Assigned';
  @override
  String get inboxTyping => 'typing…';
  @override
  String get inboxComposerHint => 'Message';
  @override
  String get inboxSavedReplies => 'Saved replies';
  @override
  String get inboxAttach => 'Attach';
  @override
  String get inboxAttachCatalog => 'Catalog product';
  @override
  String get inboxAttachImage => 'Image';
  @override
  String get inboxCreateOrder => 'Create order';
  @override
  String get inboxStepProducts => 'Products';
  @override
  String get inboxStepCheckout => 'Checkout';
  @override
  String get inboxDiscardDraft => 'Discard draft';
  @override
  String get inboxDraftRestored =>
      'Draft restored — continue where you left off';
  @override
  String get inboxDeliverToOther => 'Deliver to someone else';
  @override
  String get inboxRecipientName => 'Recipient name';
  @override
  String get inboxRecipientPhone => 'Recipient phone';
  @override
  String get inboxRecipientAddress => 'Recipient address';
  @override
  String get inboxSavedNames => 'Saved names';
  @override
  String get inboxSavedPhones => 'Saved phones';
  @override
  String get inboxSavedAddresses => 'Saved addresses';
  @override
  String get inboxRecentOrders => 'Recent orders';
  @override
  String get inboxSeeAll => 'See all';
  @override
  String get inboxShowLess => 'Show less';
  @override
  String get inboxSuccessRatio => 'Success ratio';
  @override
  String get inboxCourierHistory => 'Courier history';
  @override
  String get inboxSendTracking => 'Send tracking';
  @override
  String get inboxChooseDispatch => 'Choose dispatch';
  @override
  String get inboxTrackingSent => 'Tracking link sent to customer';
  @override
  String get inboxScanBarcode => 'Scan barcode';
  @override
  String get inboxSubtotal => 'Subtotal';
  @override
  String get inboxBack => 'Back';
  @override
  String get inboxNoCourierHistory => 'No courier history for this number';
  @override
  String get inboxDelivered => 'Delivered';
  @override
  String get inboxCancelled => 'Cancelled';
  @override
  String get inboxCustomer => 'Customer';
  @override
  String get inboxAccounts => 'Accounts';
  @override
  String get inboxThisChat => 'this chat';
  @override
  String get inboxNotLinked => 'not linked';
  @override
  String get inboxLinkCustomer => 'Link to customer';
  @override
  String get inboxLinkAnotherAccount => 'Link another account';
  @override
  String get inboxUnlinkAccount => 'Unlink';
  @override
  String get inboxNewCustomer => 'New customer';
  @override
  String get inboxCustomerName => 'Customer name';
  @override
  String get inboxCustomerPhoneRequired => 'Enter a valid mobile number';
  @override
  String get inboxCreateCustomer => 'Create customer';
  @override
  String get inboxCustomerCreatedDone => 'Customer created and linked';
  @override
  String get inboxLinkSearchHint => 'Search name, phone or account';
  @override
  String get inboxLinkedDone => 'Linked';
  @override
  String get inboxUnlinkedDone => 'This account unlinked';
  @override
  String get inboxReturned => 'Returned / cancelled';
  @override
  String get inboxOrders => 'Orders';
  @override
  String get inboxTotalSpent => 'Total spent';
  @override
  String get inboxLastOrder => 'Last order';
  @override
  String get inboxTags => 'Tags';
  @override
  String get inboxNote => 'Note';
  @override
  String get inboxAddNoteHint => 'Add a note…';
  @override
  String get inboxAssignee => 'Assigned to';
  @override
  String get inboxUnassignedLabel => 'Unassigned';
  @override
  String get inboxSelectConversation => 'Select a conversation';
  @override
  String get inboxEmptyFolder => 'Nothing here';
  @override
  String get inboxJumpToLatest => 'Latest';
  @override
  String get inboxToday => 'Today';

  @override
  String get inboxUnknownCustomer => 'Unknown customer';

  @override
  String get inboxNoMessages => 'No messages yet';

  @override
  String get inboxUndo => 'Undo';

  @override
  String get inboxFilters => 'Filters';

  @override
  String get inboxClearAll => 'Clear all';

  @override
  String get inboxAllChannels => 'All channels';

  @override
  String get inboxAccount => 'Account / Page';

  @override
  String get inboxStatusLabel => 'Status';

  @override
  String get inboxSortLabel => 'Sort';

  @override
  String get inboxNewest => 'Newest';

  @override
  String get inboxOldest => 'Oldest';

  @override
  String get inboxWaitingLongest => 'Waiting longest';

  @override
  String get inboxMostUnread => 'Most unread';

  @override
  String get inboxAnyone => 'Anyone';

  @override
  String get inboxAnyTag => 'Any tag';

  @override
  String get inboxActivityFrom => 'Activity from';

  @override
  String get inboxActivityTo => 'Activity to';

  @override
  String get inboxKnownCustomer => 'Known customer';

  @override
  String get inboxHasOrders => 'Has orders';

  @override
  String get inboxNoOrders => 'No orders';

  @override
  String get inboxUnreadOnly => 'Unread only';

  @override
  String get inboxOpen => 'Open';

  @override
  String get inboxPending => 'Pending';

  @override
  String get inboxAnyCustomer => 'Any customer';

  @override
  String get inboxAnyOrders => 'Any order history';
  @override
  String get inboxVoiceMessage => 'Voice message';
  @override
  String get inboxPhoto => 'Photo';
  @override
  String get inboxSelected => 'selected';
  @override
  String get inboxBulkAssign => 'Assign';
  @override
  String get inboxBulkTag => 'Tag';
  @override
  String get inboxPriorityHigh => 'High priority';
  @override
  String get inboxPriorityUrgent => 'Urgent';
  @override
  String get inboxSeedNotice => 'Preview data — staging connection next phase';
  @override
  @override
  String get inboxRetry => 'Retry';
  @override
  String get inboxLoadOlder => 'Load older messages';
  @override
  String get inboxOfflineStale => 'Offline — showing last loaded chats';
  @override
  String get inboxLoadFailed => 'Could not load. Check connection.';
  @override
  String get inboxSendFailed => 'Could not send — tap to retry';
  @override
  String get inboxSendStuck => 'Still not delivered — tap to retry';
  @override
  String get inboxWindowHumanAgent =>
      '24-hour window closed — sending as human agent (Meta approval may be needed)';
  @override
  String get inboxWindowClosed =>
      'Reply window closed — the customer must message first';
  @override
  String get inboxWindowTemplate =>
      '24-hour window closed — WhatsApp needs an approved template';
  @override
  String get inboxVoiceFormatUnsupported =>
      'This channel does not accept that voice format — tap to retry';
  @override
  String get inboxLive => 'Live';
  @override
  String get inboxAllPlatforms => 'All';
  @override
  String get attendanceTitle => 'Attendance';
  @override
  String get attendanceCheckIn => 'Check in';
  @override
  String get attendanceCheckOut => 'Check out';
  @override
  String get attendanceBreak => 'Take a break';
  @override
  String get attendanceResume => 'Resume work';
  @override
  String get attendanceOnBreak => 'On break';
  @override
  String get attendanceCheckedOut => 'Checked out';
  @override
  String get attendanceWorked => 'Worked today';
  @override
  String get attendanceFailed => 'Attendance action failed. Try again.';
  @override
  String get inboxOffline => 'Offline';
  @override
  String get inboxInternalNote => 'Internal note';
  @override
  String get inboxDeletedMessage => 'Message deleted';
  @override
  String get inboxAddTag => 'Add tag';
  @override
  String get inboxAttachFile => 'File';
  @override
  String get inboxUploading => 'Uploading…';
  @override
  String get inboxUploadFailed => 'Upload failed. Try again.';
  @override
  String get inboxRecording => 'Recording';
  @override
  String get inboxSendVoice => 'Send voice';
  @override
  String get inboxPauseRecording => 'Pause recording';
  @override
  String get inboxResumeRecording => 'Resume recording';
  @override
  String get inboxPlayPreview => 'Play preview';
  @override
  String get inboxPausePreview => 'Pause preview';
  @override
  String get inboxDeleteRecording => 'Delete recording';
  @override
  String get inboxSendingMessage => 'Sending message…';
  @override
  String get inboxMicDenied => 'Microphone permission denied.';
  @override
  String get themeModeLabel => 'Theme';
  @override
  String get themeSystem => 'System';
  @override
  String get themeLight => 'Light';
  @override
  String get themeDark => 'Dark';
  @override
  String get inboxMicRationale =>
      'EcoChat needs microphone access to record voice messages.';
  @override
  String get inboxMicOpenSettings => 'Open settings';
  @override
  String get inboxMicAllow => 'Allow';
  @override
  String get inboxVoiceFailed => 'Voice recording failed — try again';
  @override
  String get inboxVoiceActionFailed =>
      'Could not pause or finish the recording — your take is kept, try again';
  @override
  String get inboxRetryUnavailable =>
      'This message cannot be retried from the app — please send it again';
  @override
  String get inboxSearchOptions => 'Search…';
  @override
  String get inboxReply => 'Reply';
  @override
  String get inboxCopy => 'Copy';
  @override
  String get inboxCancelReply => 'Cancel reply';
  @override
  String get inboxGallery => 'Gallery';
  @override
  String get inboxCamera => 'Camera';
  @override
  String get inboxCaptionHint => 'Add a caption…';
  @override
  String get inboxPhotosRationale =>
      'EcoChat needs photo access to show your recent pictures here.';
  @override
  String get inboxSearchProducts => 'Search products…';
  @override
  String get inboxNoProducts => 'No products found.';
  @override
  String get inboxProductsFailed => 'Could not load products. Try again.';
  @override
  @override
  String get inboxPhone => 'Phone';
  @override
  String get inboxAddress => 'Address';
  @override
  String get inboxShippingCharge => 'Shipping charge';
  @override
  String get inboxTotal => 'Total';
  @override
  String get inboxOrderCreated => 'Order created.';
  @override
  String get inboxOrderFailed =>
      'Could not create the order. Check the details and try again.';
  @override
  String get inboxAddProduct => 'Add product';
  @override
  String get inboxQuantity => 'Qty';
  @override
  String get inboxFile => 'File';
  @override
  String get inboxVideo => 'Video';
  @override
  String get inboxChatMedia => 'Media';
  @override
  String get inboxAllMedia => 'All media';
  @override
  String get inboxNoMedia => 'No photos or videos yet';
  @override
  String get inboxLinkCopied => 'Link copied';
  @override
  String get inboxViewOnly =>
      'You can view this chat, but you do not have permission to send messages.';
  @override
  String get inboxOpenFailed => 'Could not open this file.';
  @override
  String get inboxVideoFailed => 'Could not play this video.';
  @override
  String get inboxOpenExternally => 'Open externally';
  @override
  String inboxOrderCreatedId(String id) => 'Order $id created.';
  @override
  String inboxWaitingMinutes(int minutes) => '${numText(minutes)}m waiting';
  @override
  String inboxWaitingHours(int hours) => '${numText(hours)}h waiting';

  @override
  String get helpPrintingTitle => 'Help — Printing';
  @override
  String get helpIosTitle => 'iOS printers';
  @override
  String get helpIosBody =>
      'iOS cannot reach generic Bluetooth Classic (SPP) '
      'printers — this is an Apple platform limit, and no app '
      'can work around it. On iOS you need a BLE (Bluetooth Low '
      'Energy) or MFi-certified printer.';
  @override
  String get helpAndroidTitle => 'Android printers';
  @override
  String get helpAndroidBody =>
      'Android can use Bluetooth Classic (SPP), BLE, and '
      'Wi-Fi/network printers.';
  @override
  String get helpConnectTitle => 'Printer will not connect';
  @override
  String get helpConnectBody =>
      '1. Check the printer is on and in range.\n'
      '2. Forget the printer in the phone Bluetooth settings and pair it again.\n'
      '3. On iOS, confirm the printer is BLE or MFi — a Classic-only printer will never appear.\n'
      '4. Try the Reprint action — a failed print never blocks packing.';
  @override
  String get helpReprintTitle => 'Reprint';
  @override
  String get helpReprintBody =>
      'If a sticker did not print, use Reprint from the order '
      'page or from Printer settings. Packing always succeeds '
      'even when printing fails.';
  @override
  String get helpDesktopTitle => 'Desktop (Windows/macOS)';
  @override
  String get helpDesktopBody =>
      'Network (Wi-Fi/Ethernet TCP) printers work on desktop. '
      'Bluetooth (BLE) scanning works on macOS; on Windows '
      'Bluetooth printer discovery is not available in this '
      'app — use a network printer there. '
      'USB printers and the system print spooler are NOT '
      'supported yet — if you need USB, print from a phone over '
      'Bluetooth, or use a network printer.\n\n'
      'USB barcode scanners work out of the box: they type like '
      'a keyboard, so scan on the Queue or order page without '
      'tapping a field first. Press Ctrl+1..9 to jump between '
      'sections. Use the Up/Down arrow keys to move in the queue '
      'and Enter to open the highlighted order. On wide windows '
      'the queue and the order sit side by side.';

  @override
  String get couldNotStart => 'EcoMate could not start';
  @override
  String get couldNotStartHint =>
      'Please close and reopen the app. If this keeps happening, '
      'contact support.';

  @override
  String get staffPerfTitle => 'Staff performance';
  @override
  String get staffPerfMyTitle => 'My performance';
  @override
  String get staffPerfMyNoActivity => 'No activity of yours in this range';
  @override
  String get staffPerf7Days => '7 days';
  @override
  String get staffPerf30Days => '30 days';
  @override
  String get staffPerfThisMonth => 'This month';
  @override
  String get staffPerfHandled => 'Handled';
  @override
  String get staffPerfConversationsHandled => 'Conversations handled';
  @override
  String get staffPerfReplies => 'Replies';
  @override
  String get staffPerfFirstReply => 'First reply';
  @override
  String get staffPerfHandlingTime => 'Handling time';
  @override
  String get staffPerfWaitingNow => 'Waiting now';
  @override
  String get staffPerfLongestWaiting => 'Longest waiting';
  @override
  String get staffPerfNoActivity => 'No staff activity in this range';
  @override
  String get staffPerfShowMore => 'Show more';
  @override
  String get staffPerfAvgReply => 'Average reply';
  @override
  String get inboxResponseExperience => 'Response experience';
  @override
  String get staffPerfFastestReply => 'Fastest reply';
  @override
  String get staffPerfSlowestReply => 'Slowest reply';
  @override
  String get staffPerfReplyTime => 'Reply time';

  @override
  String get staffPerfMedian => 'Median';

  @override
  String get staffPerfSlaBreach => 'SLA breach';

  @override
  String get staffPerfBusinessHours => 'Business hours';
}
