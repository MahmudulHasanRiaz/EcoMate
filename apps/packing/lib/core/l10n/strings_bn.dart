/// Bangla strings — colloquial, আপনি form, common English terms
/// transliterated into Bangla script (স্ক্যান, প্রিন্ট, হোল্ড, অর্ডার,
/// কিউ). Counts/times use Bangla digits via [numText]/[digits];
/// identifiers (order ID, SKU, phone, IP) stay Latin.
library;

import 'app_strings.dart';

class BnStrings extends AppStrings {
  const BnStrings();

  @override
  AppLanguage get language => AppLanguage.bn;

  @override
  String get cancel => 'বাতিল';
  @override
  String get close => 'বন্ধ করুন';
  @override
  String get retry => 'আবার চেষ্টা করুন';
  @override
  String get refresh => 'রিফ্রেশ';
  @override
  String get stay => 'থাকুন';
  @override
  String get leave => 'চলে যান';
  @override
  String get dismiss => 'বন্ধ করুন';
  @override
  String get settings => 'সেটিংস';
  @override
  String get help => 'সাহায্য';
  @override
  String get loading => 'লোড হচ্ছে';
  @override
  String get orDivider => 'অথবা';
  @override
  String get unknownError => 'অজানা সমস্যা';

  @override
  String moduleTitle(String moduleId, String fallback) => switch (moduleId) {
    'packing' => 'প্যাকিং',
    'orders' => 'অর্ডার',
    'pos' => 'পিওএস',
    'inbox' => 'ইনবক্স',
    _ => fallback,
  };

  @override
  String sectionTitle(String sectionId, String fallback) => switch (sectionId) {
    'home' => 'হোম',
    'queue' => 'কিউ',
    'my-hold' => 'আমার হোল্ড',
    'done' => 'সম্পন্ন',
    'more' => 'আরও',
    _ => fallback,
  };

  @override
  String moduleNotAvailable(String module) =>
      '$module এখনো এই অ্যাপে নেই। '
      'অ্যাপ মডিউলটা আসার আগে $module-এর জন্য ওয়েব অ্যাডমিন ব্যবহার করুন।';
  @override
  String get pageNotFound => 'পেজটা পাওয়া যায়নি';
  @override
  String get pageNotFoundMessage => 'এই লিংক দিয়ে অ্যাপে কিছু খোলে না।';
  @override
  String get goToApp => 'অ্যাপে যান';
  @override
  String get noAccess => 'অ্যাক্সেস নেই';
  @override
  String get serverUnavailable => 'সার্ভার পাওয়া যাচ্ছে না';
  @override
  String get noAccessMessage =>
      'এই অর্গানাইজেশনের জন্য আপনার অ্যাকাউন্ট এই অ্যাপ ব্যবহার করতে পারবে না। '
      'অর্গানাইজেশনের মালিকের কাছে অ্যাক্সেস চান, অথবা অর্গানাইজেশন বদলান।';
  @override
  String get couldNotVerifyAccess =>
      'আপনার অ্যাক্সেস যাচাই করা যায়নি। আবার চেষ্টা করুন।';
  @override
  String get accessNetworkError =>
      'সার্ভারে পৌঁছানো যায়নি। কানেকশন দেখে আবার চেষ্টা করুন।';
  @override
  String get accessTimeoutError =>
      'সার্ভার উত্তর দিতে বেশি সময় নিচ্ছে। আবার চেষ্টা করুন।';
  @override
  String accessServerError(int status) =>
      'সার্ভার থেকে সমস্যা এসেছে (${numText(status)})। পরে আবার চেষ্টা করুন।';
  @override
  String get accessForbiddenError =>
      'সার্ভার এই অর্গানাইজেশনের অ্যাক্সেস দেয়নি। '
      'অর্গানাইজেশনের মালিককে আপনার অ্যাক্সেস দেখতে বলুন।';
  @override
  String accessNoModuleFeature(String module) =>
      'এই অর্গানাইজেশনের প্যাকেজে $module নেই।';
  @override
  String accessNoPermission(String module) =>
      'এই অর্গানাইজেশনে $module ব্যবহারের অনুমতি আপনার নেই। '
      'অর্গানাইজেশনের মালিকের কাছে অ্যাক্সেস চান।';
  @override
  String get checkingAccess => 'আপনার অ্যাক্সেস যাচাই করা হচ্ছে…';
  @override
  String get settingUpOrganization => 'আপনার অর্গানাইজেশন লোড করা হচ্ছে…';
  @override
  String get diagnosticLabel => 'ডায়াগনস্টিক';
  @override
  String get switchOrganization => 'অর্গানাইজেশন বদলান';
  @override
  String get organizationLabel => 'অর্গানাইজেশন';
  @override
  String get signOut => 'সাইন আউট';
  @override
  String get signOutTitle => 'সাইন আউট করবেন?';
  @override
  String get signOutMessage => 'অর্ডার প্যাক করতে আবার সাইন ইন করতে হবে।';
  @override
  String get updateAvailable => 'আপডেট আছে';
  @override
  String get updateNow => 'আপডেট করুন';
  @override
  String get checkForUpdate => 'আপডেট আছে কিনা দেখুন';
  @override
  String get upToDate => 'সর্বশেষ সংস্করণই আছে';
  @override
  String get updateCheckFailed => 'আপডেট যাচাই করা যায়নি';
  @override
  String get downloadingUpdate => 'আপডেট ডাউনলোড হচ্ছে…';
  @override
  String updateReady(String app) => 'নতুন $app তৈরি';
  @override
  String get pickOrderFromQueue => 'কিউ থেকে একটি অর্ডার বেছে নিন';
  @override
  String get pickOrderFromQueueHint =>
      'অর্ডারটি এখানে খুলবে — লিস্ট যেমন আছে তেমনই থাকবে।';
  @override
  String leaveWithoutPackingTitle() => 'প্যাক না করে চলে যাবেন?';
  @override
  String leaveWithoutPackingBody(int verified, int total) =>
      'আপনি ${numText(total)}টির মধ্যে ${numText(verified)}টি আইটেম যাচাই করেছেন। '
      'চলে গেলে লক ছেড়ে দেওয়া হবে এবং এই অগ্রগতি মুছে যাবে।';

  @override
  String get email => 'ইমেইল';
  @override
  String get password => 'পাসওয়ার্ড';
  @override
  String get newPassword => 'নতুন পাসওয়ার্ড';
  @override
  String get continueLabel => 'এগিয়ে যান';
  @override
  String get signIn => 'সাইন ইন';
  @override
  String get useEmailCodeInstead => 'এর বদলে ইমেইল কোড ব্যবহার করুন';
  @override
  String get forgotPassword => 'পাসওয়ার্ড ভুলে গেছেন?';
  @override
  String get changeEmail => 'ইমেইল বদলান';
  @override
  String get sendCode => 'কোড পাঠান';
  @override
  String get backToSignIn => 'সাইন ইনে ফিরুন';
  @override
  String get termsNotice =>
      'এগিয়ে গেলে আপনি আমাদের সার্ভিসের শর্ত ও প্রাইভেসি পলিসিতে রাজি হচ্ছেন।';
  @override
  String get enterValidEmail => 'সঠিক ইমেইল ঠিকানা দিন।';
  @override
  String get enterYourPassword => 'আপনার পাসওয়ার্ড দিন।';
  @override
  String get newPasswordTooShort =>
      'নতুন পাসওয়ার্ড কমপক্ষে ${numText(8)} অক্ষরের হতে হবে।';
  @override
  String continueWith(String provider) => '$provider দিয়ে এগিয়ে যান';
  @override
  String get enterCode => 'কোড দিন';
  @override
  String get resetPassword => 'পাসওয়ার্ড রিসেট';
  @override
  String codeSentTo(String email) =>
      'আমরা $email-এ ${numText(6)} সংখ্যার একটি কোড পাঠিয়েছি।';
  @override
  String get code => 'কোড';
  @override
  String get verify => 'যাচাই করুন';
  @override
  String resendCodeIn(int seconds) =>
      '${numText(seconds)} সেকেন্ড পর আবার কোড পাঠান';
  @override
  String get resendCode => 'আবার কোড পাঠান';
  @override
  String get enterSixDigitCode => '${numText(6)} সংখ্যার কোডটি দিন।';
  @override
  String get passwordChanged =>
      'পাসওয়ার্ড বদলানো হয়েছে। নতুন পাসওয়ার্ড দিয়ে সাইন ইন করুন।';
  @override
  String get newCodeSent => 'নতুন কোড পাঠানো হয়েছে।';
  @override
  String get chooseYourOrganization => 'আপনার অর্গানাইজেশন বেছে নিন';
  @override
  String get couldNotLoadOrganizations =>
      'আপনার অর্গানাইজেশনগুলো লোড করা যায়নি।';
  @override
  String get noOrganizationAssigned =>
      'এই অ্যাকাউন্টে এখনো কোনো অর্গানাইজেশন দেওয়া হয়নি।';
  @override
  String get couldNotLoadSession =>
      'আপনার সেশন লোড করা যায়নি। আবার সাইন ইন করুন।';
  @override
  String get socialSignInFailed => 'সোশ্যাল সাইন ইন হয়নি। আবার চেষ্টা করুন।';
  @override
  String get socialAccountNotLinked =>
      'ওই সোশ্যাল অ্যাকাউন্টের ইমেইল আপনার EcoMate অ্যাকাউন্টের ইমেইলের সঙ্গে মেলে না। EcoMate ইমেইলের সোশ্যাল অ্যাকাউন্ট দিয়ে সাইন ইন করুন, অথবা পাসওয়ার্ড ব্যবহার করুন।';
  @override
  String get twoFactorRequired =>
      'এই অ্যাকাউন্টের জন্য টু-ফ্যাক্টর অথেনটিকেশন লাগবে।';

  @override
  String get sessionExpired => 'সেশন শেষ হয়ে গেছে। আবার সাইন ইন করুন।';
  @override
  String get invalidEmailOrPassword => 'ইমেইল বা পাসওয়ার্ড ভুল।';
  @override
  String get noAccessError => 'আপনার অ্যাক্সেস নেই।';
  @override
  String get conflictError => 'কনফ্লিক্ট হয়েছে।';
  @override
  String get invalidInput => 'ভুল তথ্য দেওয়া হয়েছে।';
  @override
  String get notFoundError => 'পাওয়া যায়নি।';
  @override
  String get serverError => 'সার্ভারে সমস্যা। আবার চেষ্টা করুন।';
  @override
  String get offlineError => 'আপনি অফলাইনে আছেন।';
  @override
  String get requestTimedOut =>
      'সময় শেষ হয়ে গেছে। কানেকশন দেখে আবার চেষ্টা করুন।';
  @override
  String unexpectedResponse(String uri) => '$uri থেকে অপ্রত্যাশিত উত্তর এসেছে।';
  @override
  String get invalidServerResponse => 'সার্ভার থেকে ভুল উত্তর এসেছে।';
  @override
  String requestFailed(int status) => 'রিকোয়েস্ট হয়নি (${numText(status)})।';
  @override
  String get noActiveOrganization =>
      'কোনো অর্গানাইজেশন বেছে নেওয়া হয়নি। আগে একটি অর্গানাইজেশন বেছে নিন।';
  @override
  String get offlineCannotOpenOrder =>
      'আপনি অফলাইনে আছেন। কানেকশন না ফেরা পর্যন্ত এই অর্ডার লক '
      'করা বা খোলা যাবে না।';
  @override
  String get queuedWorkWaitingSync =>
      'এই অর্ডারের আগের সেভ করা কাজ এখনো সিঙ্কের অপেক্ষায় আছে।';

  @override
  String get scanSticker => 'স্টিকার স্ক্যান করুন';
  @override
  String get printerConnected => 'প্রিন্টার কানেক্ট হয়েছে';
  @override
  String get noPrinterConnected => 'কোনো প্রিন্টার কানেক্ট নেই';
  @override
  String get connectedPrinter => 'কানেক্ট করা প্রিন্টার';
  @override
  String get connectPrinterHint =>
      'স্টিকার প্রিন্ট করতে প্রিন্টার কানেক্ট করুন।';
  @override
  String queueCountTitle(int total) => 'কিউ (${numText(total)})';
  @override
  String get seeAll => 'সব দেখুন';
  @override
  String get queueEmpty => 'কিউ খালি।';
  @override
  String get modules => 'মডিউল';
  @override
  String get packed => 'প্যাক হয়েছে';
  @override
  String get held => 'হোল্ডে আছে';
  @override
  String get queue => 'কিউ';
  @override
  String get assignedToMe => 'আমাকে দেওয়া';
  @override
  String itemsCount(int count) => '${numText(count)}টি আইটেম';
  @override
  String customerItemsLine(String customerName, int count) =>
      '$customerName · ${itemsCount(count)}';

  @override
  String get packing => 'প্যাকিং';
  @override
  String get printerSettings => 'প্রিন্টার সেটিংস';
  @override
  String get scan => 'স্ক্যান';
  @override
  String get typeOrderIdHint => 'অর্ডার আইডি লিখুন (যেমন ORD-261129-0001)';
  @override
  String orderNotFound(String code) => '$code অর্ডারটি পাওয়া যায়নি।';
  @override
  String orderAlreadyPacked(String code) =>
      '$code অর্ডারটি আগেই প্যাক হয়ে গেছে।';
  @override
  String showingOf(int shown, int total) =>
      '${numText(total)}টির মধ্যে ${numText(shown)}টি দেখানো হচ্ছে';
  @override
  String get printStickers => 'স্টিকার প্রিন্ট করুন';
  @override
  String get done => 'সম্পন্ন';
  @override
  String noOrdersMatch(String search) =>
      '"$search"-এর সাথে কোনো অর্ডার মেলেনি।';
  @override
  String beingPackedBy(String packerName) => '$packerName প্যাক করছেন';
  @override
  String printedStickers(int printed) =>
      '${numText(printed)}টি স্টিকার প্রিন্ট হয়েছে।';
  @override
  String printedStickersPartial(int printed, int total, int failed) =>
      '${numText(total)}টির মধ্যে ${numText(printed)}টি স্টিকার প্রিন্ট হয়েছে — '
      '${numText(failed)}টি হয়নি। প্রিন্টার দেখে আবার চেষ্টা করুন।';
  @override
  String get printing => 'প্রিন্ট হচ্ছে…';
  @override
  String printStickersCount(int count) =>
      '${numText(count)}টি স্টিকার প্রিন্ট করুন';

  @override
  String get history => 'হিস্ট্রি';
  @override
  String get myHold => 'আমার হোল্ড';
  @override
  String get noPackedOrders => 'এখনো কোনো অর্ডার প্যাক হয়নি।';
  @override
  String get noHeldOrders => 'হোল্ডে কোনো অর্ডার নেই।';

  @override
  String get closeOrder => 'বন্ধ করুন';
  @override
  String get reprintSticker => 'স্টিকার আবার প্রিন্ট করুন';
  @override
  String get reprint => 'আবার প্রিন্ট';
  @override
  String verifiedOf(int verified, int total) =>
      '${numText(verified)}/${numText(total)} যাচাই হয়েছে';
  @override
  String qtyOf(int verified, int quantity) =>
      '${numText(verified)}/${numText(quantity)}';
  @override
  String get strictScan => 'স্ট্রিক্ট স্ক্যান';
  @override
  String get manual => 'ম্যানুয়াল';
  @override
  String get hold => 'হোল্ড';
  @override
  String get pack => 'প্যাক করুন';
  @override
  String skuLine(String sku) => 'SKU: $sku';
  @override
  String verificationModeSet(bool strict) =>
      'যাচাইয়ের মোড: ${strict ? 'স্ট্রিক্ট স্ক্যান' : 'ম্যানুয়াল'}';
  @override
  String wrongProductSku(String code) =>
      'ভুল প্রোডাক্ট! SKU "$code" এই অর্ডারের নয়!';
  @override
  String get scannedProductNotOnOrder =>
      'স্ক্যান করা প্রোডাক্টটি এই অর্ডারে নেই।';
  @override
  String productAlreadyVerified(String productName) =>
      '"$productName" আগেই পুরোপুরি যাচাই হয়ে গেছে।';
  @override
  String verifiedProduct(String productName) => '$productName যাচাই হয়েছে';
  @override
  String verifiedProductPendingSync(String productName) =>
      '$productName যাচাই হয়েছে — সিঙ্ক বাকি';
  @override
  String get strictScanTapBlocked =>
      'স্ট্রিক্ট স্ক্যান মোড চালু আছে। প্রোডাক্টের বারকোড/SKU স্ক্যান করে যাচাই করুন।';
  @override
  String get packedOfflinePendingSync => 'অফলাইনে প্যাক হয়েছে — সিঙ্ক বাকি';
  @override
  String get packedPrintFromSettings =>
      'প্যাক হয়েছে — প্রিন্টার সেটিংস থেকে প্রিন্ট করুন';
  @override
  String packedOrder(String displayId) => '$displayId প্যাক হয়েছে';
  @override
  String get stickerReprinted => 'স্টিকার আবার প্রিন্ট হয়েছে।';
  @override
  String get holdOfflinePendingSync =>
      'অফলাইনে হোল্ডে রাখা হয়েছে — সিঙ্ক বাকি';
  @override
  String get orderPlacedOnHold => 'অর্ডারটি হোল্ডে রাখা হয়েছে।';
  @override
  String packedScanNext(String displayId) =>
      '$displayId প্যাক হয়েছে — পরের স্টিকারটি স্ক্যান করুন।';
  @override
  String get scanStickerHint =>
      'স্টিকার স্ক্যান করে অর্ডার খুলুন। ক্যামেরা খোলাই থাকবে — '
      'প্যাক শেষ হলেই পরের স্টিকার স্ক্যান করুন।';
  @override
  String putOnHoldTitle(String displayId) => '$displayId হোল্ডে রাখুন';
  @override
  String get selectReason => 'কারণ বেছে নিন *';
  @override
  String get notesOptional => 'নোট (ইচ্ছে হলে)';
  @override
  String get notesHint => 'সমস্যাটা নিয়ে কিছু লিখুন...';
  @override
  String get confirmHold => 'হোল্ড নিশ্চিত করুন';
  @override
  String holdReasonLabel(String reason) => switch (reason) {
    'Product Missing' => 'প্রোডাক্ট পাওয়া যাচ্ছে না',
    'Stock Issue' => 'স্টকে সমস্যা',
    'Damaged Product' => 'প্রোডাক্ট নষ্ট',
    'Waiting for Approval' => 'অনুমোদনের অপেক্ষায়',
    'Customer Request' => 'কাস্টমারের অনুরোধ',
    'Other' => 'অন্য কারণ',
    _ => reason,
  };

  @override
  String get typeSkuManually => 'SKU নিজে লিখুন';
  @override
  String get typeOrderIdManually => 'অর্ডার আইডি নিজে লিখুন';
  @override
  String get cameraOffTypeCode => 'ক্যামেরা বন্ধ — নিচে কোড লিখুন';
  @override
  String get torchOn => 'টর্চ জ্বালান';
  @override
  String get torchOff => 'টর্চ নিভান';
  @override
  String get pointCameraAtProduct => 'প্রোডাক্টের বারকোডে ক্যামেরা ধরুন';
  @override
  String get pointCameraAtSticker => 'অর্ডারের স্টিকারে ক্যামেরা ধরুন';
  @override
  String get cameraBlocked => 'ক্যামেরা ব্লক করা';
  @override
  String get cameraPermissionHelp =>
      'স্ক্যান করতে ক্যামেরার অনুমতি দিন: সেটিংস খুলুন, Apps-এ যান, '
      'EcoMate-তে ট্যাপ করুন, Permissions খুলে Camera চালু করুন। '
      'ততক্ষণ নিচে কোড লিখতে পারবেন।';
  @override
  String get cameraStartFailedHelp =>
      'ক্যামেরা চালু করা যায়নি। অন্য কোনো অ্যাপ ক্যামেরা ব্যবহার '
      'করছে কি না দেখে আবার চেষ্টা করুন — অথবা নিচে কোড লিখুন।';

  @override
  String staleCachedData(String? time) =>
      'অফলাইন — ${time == null ? '' : '${digits(time)}-এর '}সেভ করা তথ্য '
      'দেখানো হচ্ছে। এটি হালনাগাদ নাও হতে পারে।';
  @override
  String get sessionExpiredSync =>
      'সেশন শেষ হয়ে গেছে — বাকি কাজ সিঙ্ক করতে আবার সাইন ইন করুন।';
  @override
  String changesPendingSync(int count) =>
      '${numText(count)}টি পরিবর্তন সিঙ্ক বাকি।';
  @override
  String changesCouldNotSync(int count) =>
      '${numText(count)}টি পরিবর্তন সিঙ্ক হয়নি।';
  @override
  String conflictsNeedReview(int count) =>
      '${numText(count)}টি কনফ্লিক্ট দেখা দরকার।';
  @override
  String get review => 'দেখুন';
  @override
  String get syncing => 'সিঙ্ক হচ্ছে…';
  @override
  String get syncNow => 'এখনই সিঙ্ক করুন';
  @override
  String get sync => 'সিঙ্ক';
  @override
  String get allChangesSynced => 'সব পরিবর্তন সিঙ্ক হয়ে গেছে';
  @override
  String get reviewSyncConflicts => 'সিঙ্ক কনফ্লিক্ট দেখুন';
  @override
  String get syncConflicts => 'সিঙ্ক কনফ্লিক্ট';
  @override
  String get noConflictsLeft => 'আর কোনো কনফ্লিক্ট নেই।';
  @override
  String conflictEntryTitle(String kindLabel, String orderId) =>
      '$kindLabel — অর্ডার $orderId';
  @override
  String get discard => 'বাদ দিন';
  @override
  String mutationKindLabel(String kind) => switch (kind) {
    'pack' => 'প্যাক',
    'hold' => 'হোল্ড',
    'scan' => 'স্ক্যান',
    _ => kind,
  };
  @override
  String get queuedScanMismatch =>
      'সেভ করা স্ক্যানটি সার্ভারে এই অর্ডারের সাথে মেলেনি।';
  @override
  String unknownQueuedAction(String kind) => 'অজানা সেভ করা কাজ: $kind';

  @override
  String get more => 'আরও';
  @override
  String get languageTitle => 'ভাষা';
  @override
  String get languageEnglish => 'English';
  @override
  String get languageBangla => 'বাংলা';

  @override
  String get closePendingTitle => 'সিঙ্ক বাকি রেখে বন্ধ করবেন?';
  @override
  String closePendingBody(int pending, int conflicts) {
    final parts = <String>[
      if (pending > 0) '${numText(pending)}টি পরিবর্তন সিঙ্ক বাকি',
      if (conflicts > 0) '${numText(conflicts)}টি কনফ্লিক্ট দেখা দরকার',
    ];
    return '${parts.join(' এবং ')}। আপনার কাজ এই ডিভাইসে সেভ আছে — '
        'পরের বার অ্যাপ খুললেই সিঙ্ক হয়ে যাবে।';
  }

  @override
  String get closeAnyway => 'তবুও বন্ধ করুন';
  @override
  String get keepAppOpen => 'অ্যাপ খোলা রাখুন';

  @override
  String get discoveredPrinters => 'পাওয়া প্রিন্টার';
  @override
  String get noPrintersFoundYet =>
      'এখনো কোনো প্রিন্টার পাওয়া যায়নি। "প্রিন্টার খুঁজুন"-এ ট্যাপ করুন।';
  @override
  String get scanForPrinters => 'প্রিন্টার খুঁজুন';
  @override
  String get bluetoothPrinters => 'ব্লুটুথ প্রিন্টার';
  @override
  String get windowsBluetoothUnavailable =>
      'এই অ্যাপে Windows-এ ব্লুটুথ প্রিন্টার খোঁজা যায় না। '
      'নিচের নেটওয়ার্ক (ওয়াই-ফাই/ইথারনেট) প্রিন্টার ব্যবহার করুন।';
  @override
  String get networkPrinterWifi => 'নেটওয়ার্ক প্রিন্টার (ওয়াই-ফাই)';
  @override
  String get addAndConnect => 'যোগ করে কানেক্ট করুন';
  @override
  String get printTestPage => 'টেস্ট পেজ প্রিন্ট করুন';
  @override
  String get savedPrinter => 'সেভ করা প্রিন্টার';
  @override
  String get noPrinterSaved => 'এখনো কোনো প্রিন্টার সেভ করা হয়নি।';
  @override
  String get connect => 'কানেক্ট করুন';
  @override
  String get disconnect => 'ডিসকানেক্ট করুন';
  @override
  String get forget => 'ভুলে যান';
  @override
  String get bluetoothLe => 'ব্লুটুথ LE';
  @override
  String get bluetoothClassic => 'ব্লুটুথ ক্লাসিক';
  @override
  String get wifi => 'ওয়াই-ফাই';
  @override
  String get connected => 'কানেক্ট হয়েছে';
  @override
  String get connecting => 'কানেক্ট হচ্ছে…';
  @override
  String get errorLabel => 'সমস্যা';
  @override
  String get disconnected => 'কানেক্ট নেই';
  @override
  String get iosClassicNote =>
      'খেয়াল করুন: আইওএস-এ ব্লুটুথ ক্লাসিক প্রিন্টার কাজ করে না — '
      'অ্যাপল শুধু BLE অথবা MFi-সার্টিফায়েড প্রিন্টার চলতে দেয়। '
      'এই ডিভাইসে BLE অথবা ওয়াই-ফাই প্রিন্টার ব্যবহার করুন।';
  @override
  String get noPrintersFoundScanAgain =>
      'কোনো প্রিন্টার পাওয়া যায়নি। প্রিন্টার চালু আছে এবং পেয়ারিং '
      'মোডে আছে কি না দেখে আবার খুঁজুন।';
  @override
  String connectedToPrinter(String name) => '$name-এ কানেক্ট হয়েছে।';
  @override
  String get savedPrinterCleared => 'সেভ করা প্রিন্টার মুছে ফেলা হয়েছে।';
  @override
  String get enterPrinterIpFirst => 'আগে প্রিন্টারের IP ঠিকানা দিন।';
  @override
  String get noPrinterConnectedFirst =>
      'কোনো প্রিন্টার কানেক্ট নেই। আগে প্রিন্টার কানেক্ট করুন।';
  @override
  String get testPageSent => 'টেস্ট পেজ পাঠানো হয়েছে।';
  @override
  String testPageRetryHint(String error) =>
      '$error আবার চেষ্টা করতে "টেস্ট পেজ প্রিন্ট করুন"-এ ট্যাপ করুন।';

  @override
  String printerDiscoveryFailed(String detail) =>
      'প্রিন্টার খোঁজা যায়নি: $detail';
  @override
  String couldNotConnectPrinter(String name, String detail) =>
      '$name-এ কানেক্ট করা যায়নি: $detail';
  @override
  String get noPrinterConnectedPickFirst =>
      'কোনো প্রিন্টার কানেক্ট নেই। আগে প্রিন্টার সেটিংস থেকে প্রিন্টার বেছে নিন।';
  @override
  String bluetoothScanFailed(String detail) => 'ব্লুটুথ স্ক্যান হয়নি: $detail';
  @override
  String blePrinterName(String id) => 'BLE প্রিন্টার ($id)';
  @override
  String get bleTransportMismatch =>
      'BLE দিয়ে BLE নয় এমন প্রিন্টারে কানেক্ট করা যায় না।';
  @override
  String couldNotReadPrinterServices(String detail) =>
      'প্রিন্টারের সার্ভিস পড়া যায়নি: $detail';
  @override
  String get printerNoWritableCharacteristic =>
      'প্রিন্টারে লেখা যায় এমন ব্লুটুথ ক্যারেক্টারিস্টিক নেই। '
      'এই মডেলের নিজের SDK লাগতে পারে।';
  @override
  String get blePrinterNotConnected =>
      'BLE প্রিন্টার কানেক্ট নেই। আবার কানেক্ট করে চেষ্টা করুন।';
  @override
  String bleWriteFailed(String detail) => 'BLE-তে পাঠানো যায়নি: $detail';
  @override
  String get networkTransportMismatch =>
      'নেটওয়ার্ক দিয়ে নেটওয়ার্ক নয় এমন প্রিন্টারে কানেক্ট করা যায় না।';
  @override
  String couldNotConnectAddress(String address, String detail) =>
      '$address-এ কানেক্ট করা যায়নি: $detail';
  @override
  String get printerAddressEmpty =>
      'প্রিন্টারের ঠিকানা খালি। 192.168.1.50-এর মতো IP দিন।';
  @override
  String get printerPortNotNumber =>
      'প্রিন্টারের পোর্ট সংখ্যা হতে হবে, যেমন 192.168.1.50:9100।';
  @override
  String get printerAddressInvalid =>
      'প্রিন্টারের ঠিকানা 192.168.1.50 অথবা 192.168.1.50:9100-এর মতো IP হতে হবে।';
  @override
  String networkPrinterNotConnected(String? hostPort) =>
      'নেটওয়ার্ক প্রিন্টার কানেক্ট নেই'
      '${hostPort == null ? '' : ' ($hostPort)'}। '
      'আবার কানেক্ট করে চেষ্টা করুন।';
  @override
  String get networkPrinterTimeout =>
      'নেটওয়ার্ক প্রিন্টার সময়মতো প্রিন্ট নেয়নি। '
      'প্রিন্টার চালু আছে কি না দেখে আবার কানেক্ট করুন।';
  @override
  String get wifiPrintingNotOnWeb =>
      'ওয়েবে ওয়াই-ফাই প্রিন্ট করা যায় না। '
      'অ্যান্ড্রয়েড অথবা আইওএস অ্যাপ ব্যবহার করুন।';
  @override
  String networkWriteFailed(String detail) =>
      'নেটওয়ার্কে পাঠানো যায়নি: $detail';
  @override
  String get classicTransportMismatch =>
      'ক্লাসিক দিয়ে ক্লাসিক নয় এমন প্রিন্টারে কানেক্ট করা যায় না।';
  @override
  String get classicNotSupportedDevice =>
      'এই ডিভাইসে ব্লুটুথ ক্লাসিক প্রিন্টার চলবে না। '
      'এর বদলে BLE অথবা ওয়াই-ফাই/নেটওয়ার্ক প্রিন্টার ব্যবহার করুন।';
  @override
  String get classicNotSetUp =>
      'এই বিল্ডে ব্লুটুথ ক্লাসিক এখনো সেট আপ করা হয়নি। '
      'BLE অথবা ওয়াই-ফাই প্রিন্টার ব্যবহার করুন।';
  @override
  String couldNotConnectClassic(String address, String detail) =>
      'ক্লাসিক প্রিন্টার $address-এ কানেক্ট করা যায়নি: $detail';
  @override
  String get classicPrinterNotConnected =>
      'ক্লাসিক প্রিন্টার কানেক্ট নেই। আবার কানেক্ট করে চেষ্টা করুন।';
  @override
  String classicWriteFailed(String detail) => 'ক্লাসিকে পাঠানো যায়নি: $detail';
  @override
  String couldNotReachPrinter(String hostPort, String detail) =>
      '$hostPort-এ পৌঁছানো যায়নি ($detail)। '
      'প্রিন্টার চালু আছে এবং একই নেটওয়ার্কে আছে কি না দেখুন।';

  // ---- Inbox ---------------------------------------------------------
  @override
  String get inboxTitle => 'ইনবক্স';
  @override
  String get inboxFolderAll => 'সব';
  @override
  String get inboxFolderUnread => 'অপঠিত';
  @override
  String get inboxFolderMine => 'আমার';
  @override
  String get inboxFolderUnassigned => 'অ্যাসাইন হয়নি';
  @override
  String get inboxFolderWaiting => 'অপেক্ষায়';
  @override
  String get inboxSearchHint => 'নাম, ফোন, ইমেইল, আইডি খুঁজুন';
  @override
  String get inboxAssignToMe => 'আমাকে অ্যাসাইন করুন';
  @override
  String get inboxResolve => 'সমাধান হয়েছে';
  @override
  String get inboxResolved => 'সমাধান হয়েছে';
  @override
  String get inboxAssigned => 'অ্যাসাইন হয়েছে';
  @override
  String get inboxTyping => 'লিখছেন…';
  @override
  String get inboxComposerHint => 'মেসেজ';
  @override
  String get inboxSavedReplies => 'সেভড রিপ্লাই';
  @override
  String get inboxAttach => 'অ্যাটাচ';
  @override
  String get inboxAttachCatalog => 'ক্যাটালগ প্রোডাক্ট';
  @override
  String get inboxAttachImage => 'ছবি';
  @override
  String get inboxCreateOrder => 'অর্ডার তৈরি করুন';
  @override
  String get inboxStepProducts => 'পণ্য';
  @override
  String get inboxStepCheckout => 'চেকআউট';
  @override
  String get inboxDiscardDraft => 'ড্রাফট বাদ দিন';
  @override
  String get inboxDraftRestored =>
      'ড্রাফট ফিরে এসেছে — যেখানে ছেড়েছিলেন সেখান থেকে চালিয়ে যান';
  @override
  String get inboxDeliverToOther => 'অন্য কারো কাছে ডেলিভারি';
  @override
  String get inboxRecipientName => 'যিনি পাবেন তার নাম';
  @override
  String get inboxRecipientPhone => 'যিনি পাবেন তার ফোন';
  @override
  String get inboxRecipientAddress => 'যিনি পাবেন তার ঠিকানা';
  @override
  String get inboxSavedNames => 'সেভ করা নাম';
  @override
  String get inboxSavedPhones => 'সেভ করা ফোন';
  @override
  String get inboxSavedAddresses => 'সেভ করা ঠিকানা';
  @override
  String get inboxRecentOrders => 'সাম্প্রতিক অর্ডার';
  @override
  String get inboxSeeAll => 'সব দেখুন';
  @override
  String get inboxShowLess => 'কম দেখুন';
  @override
  String get inboxSuccessRatio => 'সফলতার হার';
  @override
  String get inboxCourierHistory => 'কুরিয়ার হিস্ট্রি';
  @override
  String get inboxSendTracking => 'ট্র্যাকিং পাঠান';
  @override
  String get inboxChooseDispatch => 'ডিসপ্যাচ বেছে নিন';
  @override
  String get inboxTrackingSent => 'কাস্টমারকে ট্র্যাকিং লিংক পাঠানো হয়েছে';
  @override
  String get inboxScanBarcode => 'বারকোড স্ক্যান করুন';
  @override
  String get inboxSubtotal => 'সাবটোটাল';
  @override
  String get inboxBack => 'পেছনে';
  @override
  String get inboxNoCourierHistory => 'এই নম্বরে কুরিয়ার হিস্ট্রি নেই';
  @override
  String get inboxDelivered => 'ডেলিভারি হয়েছে';
  @override
  String get inboxCancelled => 'বাতিল';
  @override
  String get inboxCustomer => 'কাস্টমার';
  @override
  String get inboxAccounts => 'অ্যাকাউন্টসমূহ';
  @override
  String get inboxThisChat => 'এই চ্যাট';
  @override
  String get inboxNotLinked => 'লিংক করা নয়';
  @override
  String get inboxLinkCustomer => 'কাস্টমারের সঙ্গে লিংক করুন';
  @override
  String get inboxLinkAnotherAccount => 'অন্য অ্যাকাউন্ট লিংক করুন';
  @override
  String get inboxUnlinkAccount => 'আনলিংক';
  @override
  String get inboxNewCustomer => 'নতুন কাস্টমার';
  @override
  String get inboxCustomerName => 'কাস্টমারের নাম';
  @override
  String get inboxCustomerPhoneRequired => 'সঠিক মোবাইল নম্বর দিন';
  @override
  String get inboxCreateCustomer => 'কাস্টমার তৈরি করুন';
  @override
  String get inboxCustomerCreatedDone => 'কাস্টমার তৈরি ও লিংক হয়েছে';
  @override
  String get inboxLinkSearchHint => 'নাম, ফোন বা অ্যাকাউন্ট খুঁজুন';
  @override
  String get inboxLinkedDone => 'লিংক হয়েছে';
  @override
  String get inboxUnlinkedDone => 'এই অ্যাকাউন্ট আনলিংক হয়েছে';
  @override
  String get inboxReturned => 'রিটার্ন / বাতিল';
  @override
  String get inboxOrders => 'অর্ডার';
  @override
  String get inboxTotalSpent => 'মোট কেনাকাটা';
  @override
  String get inboxLastOrder => 'শেষ অর্ডার';
  @override
  String get inboxTags => 'ট্যাগ';
  @override
  String get inboxNote => 'নোট';
  @override
  String get inboxAddNoteHint => 'নোট লিখুন…';
  @override
  String get inboxAssignee => 'অ্যাসাইন করা';
  @override
  String get inboxUnassignedLabel => 'অ্যাসাইন হয়নি';
  @override
  String get inboxSelectConversation => 'একটা কথোপকথন বেছে নিন';
  @override
  String get inboxEmptyFolder => 'এখানে কিছু নেই';
  @override
  String get inboxJumpToLatest => 'সর্বশেষ';
  @override
  String get inboxToday => 'আজ';

  @override
  String get inboxUnknownCustomer => 'অজানা কাস্টমার';

  @override
  String get inboxNoMessages => 'এখনো কোনো মেসেজ নেই';

  @override
  String get inboxUndo => 'ফিরিয়ে নিন';

  @override
  String get inboxFilters => 'ফিল্টার';

  @override
  String get inboxClearAll => 'সব মুছুন';

  @override
  String get inboxAllChannels => 'সব চ্যানেল';

  @override
  String get inboxAccount => 'অ্যাকাউন্ট / পেজ';

  @override
  String get inboxStatusLabel => 'অবস্থা';

  @override
  String get inboxSortLabel => 'সাজানো';

  @override
  String get inboxNewest => 'নতুন আগে';

  @override
  String get inboxOldest => 'পুরনো আগে';

  @override
  String get inboxWaitingLongest => 'বেশি অপেক্ষা আগে';

  @override
  String get inboxMostUnread => 'বেশি আনরিড আগে';

  @override
  String get inboxAnyone => 'যে কেউ';

  @override
  String get inboxAnyTag => 'যেকোনো ট্যাগ';

  @override
  String get inboxActivityFrom => 'কার্যকলাপ শুরু';

  @override
  String get inboxActivityTo => 'কার্যকলাপ শেষ';

  @override
  String get inboxKnownCustomer => 'পরিচিত কাস্টমার';

  @override
  String get inboxHasOrders => 'অর্ডার আছে';

  @override
  String get inboxNoOrders => 'অর্ডার নেই';

  @override
  String get inboxUnreadOnly => 'শুধু আনরিড';

  @override
  String get inboxOpen => 'খোলা';

  @override
  String get inboxPending => 'অপেক্ষমাণ';

  @override
  String get inboxAnyCustomer => 'যেকোনো কাস্টমার';

  @override
  String get inboxAnyOrders => 'যেকোনো অর্ডার ইতিহাস';
  @override
  String get inboxVoiceMessage => 'ভয়েস মেসেজ';
  @override
  String get inboxPhoto => 'ছবি';
  @override
  String get inboxSelected => 'সিলেক্ট করা';
  @override
  String get inboxBulkAssign => 'অ্যাসাইন';
  @override
  String get inboxBulkTag => 'ট্যাগ';
  @override
  String get inboxPriorityHigh => 'বেশি গুরুত্বপূর্ণ';
  @override
  String get inboxPriorityUrgent => 'জরুরি';
  @override
  String get inboxSeedNotice => 'প্রিভিউ ডেটা — পরের ধাপে স্টেজিং কানেকশন';
  @override
  @override
  String get inboxRetry => 'আবার চেষ্টা করুন';
  @override
  String get inboxLoadOlder => 'আগের মেসেজ দেখুন';
  @override
  String get inboxOfflineStale => 'অফলাইন — শেষ লোড করা চ্যাট দেখাচ্ছে';
  @override
  String get inboxLoadFailed => 'লোড হয়নি। কানেকশন দেখুন।';
  @override
  String get inboxSendFailed => 'পাঠানো যায়নি — আবার পাঠাতে ট্যাপ করুন';
  @override
  String get inboxSendStuck => 'এখনো পৌঁছায়নি — আবার পাঠাতে ট্যাপ করুন';
  @override
  String get inboxWindowHumanAgent =>
      '২৪ ঘণ্টার উইন্ডো বন্ধ — হিউম্যান এজেন্ট হিসেবে পাঠানো হচ্ছে (Meta অনুমোদন লাগতে পারে)';
  @override
  String get inboxWindowClosed =>
      'রিপ্লাই উইন্ডো বন্ধ — আগে কাস্টমারকে মেসেজ করতে হবে';
  @override
  String get inboxWindowTemplate =>
      '২৪ ঘণ্টার উইন্ডো বন্ধ — WhatsApp-এ অনুমোদিত টেমপ্লেট লাগবে';
  @override
  String get inboxVoiceFormatUnsupported =>
      'এই চ্যানেল এই ভয়েস ফরম্যাট নেয় না — আবার পাঠাতে ট্যাপ করুন';
  @override
  String get inboxLive => 'লাইভ';
  @override
  String get inboxAllPlatforms => 'সব';
  @override
  String get attendanceTitle => 'অ্যাটেনডেন্স';
  @override
  String get attendanceCheckIn => 'চেক ইন';
  @override
  String get attendanceCheckOut => 'চেক আউট';
  @override
  String get attendanceBreak => 'ব্রেক নিন';
  @override
  String get attendanceResume => 'কাজে ফিরুন';
  @override
  String get attendanceOnBreak => 'ব্রেকে আছেন';
  @override
  String get attendanceCheckedOut => 'চেক আউট হয়েছে';
  @override
  String get attendanceWorked => 'আজ কাজ করেছেন';
  @override
  String get attendanceFailed => 'অ্যাটেনডেন্স কাজটি হয়নি। আবার চেষ্টা করুন।';
  @override
  String get inboxOffline => 'অফলাইন';
  @override
  String get inboxInternalNote => 'ইন্টারনাল নোট';
  @override
  String get inboxDeletedMessage => 'মেসেজ মুছে ফেলা হয়েছে';
  @override
  String get inboxAddTag => 'ট্যাগ যোগ করুন';
  @override
  String get inboxAttachFile => 'ফাইল';
  @override
  String get inboxUploading => 'আপলোড হচ্ছে…';
  @override
  String get inboxUploadFailed => 'আপলোড হয়নি। আবার চেষ্টা করুন।';
  @override
  String get inboxRecording => 'রেকর্ড হচ্ছে';
  @override
  String get inboxSendVoice => 'ভয়েস পাঠান';
  @override
  String get inboxPauseRecording => 'রেকর্ডিং থামান';
  @override
  String get inboxResumeRecording => 'রেকর্ডিং চালিয়ে যান';
  @override
  String get inboxPlayPreview => 'প্রিভিউ শুনুন';
  @override
  String get inboxPausePreview => 'প্রিভিউ থামান';
  @override
  String get inboxDeleteRecording => 'রেকর্ডিং মুছুন';
  @override
  String get inboxSendingMessage => 'মেসেজ পাঠানো হচ্ছে…';
  @override
  String get inboxMicDenied => 'মাইক্রোফোনের অনুমতি পাওয়া যায়নি।';
  @override
  String get themeModeLabel => 'থিম';
  @override
  String get themeSystem => 'সিস্টেম';
  @override
  String get themeLight => 'লাইট';
  @override
  String get themeDark => 'ডার্ক';
  @override
  String get inboxMicRationale =>
      'ভয়েস মেসেজ রেকর্ড করতে EcoChat-এর মাইক্রোফোনের অনুমতি লাগবে।';
  @override
  String get inboxMicOpenSettings => 'সেটিংস খুলুন';
  @override
  String get inboxMicAllow => 'অনুমতি দিন';
  @override
  String get inboxVoiceFailed => 'ভয়েস রেকর্ড হয়নি — আবার চেষ্টা করুন';
  @override
  String get inboxVoiceActionFailed =>
      'রেকর্ডিং পজ বা শেষ করা যায়নি — আপনার রেকর্ডিং রাখা আছে, আবার চেষ্টা করুন';
  @override
  String get inboxRetryUnavailable =>
      'এই মেসেজটি অ্যাপ থেকে আবার পাঠানো যাচ্ছে না — অনুগ্রহ করে নতুন করে পাঠান';
  @override
  String get inboxSearchOptions => 'খুঁজুন…';
  @override
  String get inboxReply => 'রিপ্লাই';
  @override
  String get inboxCopy => 'কপি';
  @override
  String get inboxCancelReply => 'রিপ্লাই বাতিল';
  @override
  String get inboxGallery => 'গ্যালারি';
  @override
  String get inboxCamera => 'ক্যামেরা';
  @override
  String get inboxCaptionHint => 'ক্যাপশন লিখুন…';
  @override
  String get inboxPhotosRationale =>
      'সাম্প্রতিক ছবি দেখাতে EcoChat-এর ছবির অনুমতি লাগবে।';
  @override
  String get inboxSearchProducts => 'প্রোডাক্ট খুঁজুন…';
  @override
  String get inboxNoProducts => 'কোনো প্রোডাক্ট পাওয়া যায়নি।';
  @override
  String get inboxProductsFailed => 'প্রোডাক্ট লোড হয়নি। আবার চেষ্টা করুন।';
  @override
  @override
  String get inboxPhone => 'ফোন';
  @override
  String get inboxAddress => 'ঠিকানা';
  @override
  String get inboxShippingCharge => 'ডেলিভারি চার্জ';
  @override
  String get inboxTotal => 'মোট';
  @override
  String get inboxOrderCreated => 'অর্ডার তৈরি হয়েছে।';
  @override
  String get inboxOrderFailed =>
      'অর্ডার তৈরি হয়নি। তথ্য দেখে আবার চেষ্টা করুন।';
  @override
  String get inboxAddProduct => 'প্রোডাক্ট যোগ করুন';
  @override
  String get inboxQuantity => 'পরিমাণ';
  @override
  String get inboxFile => 'ফাইল';
  @override
  String get inboxVideo => 'ভিডিও';
  @override
  String get inboxChatMedia => 'মিডিয়া';
  @override
  String get inboxAllMedia => 'সব মিডিয়া';
  @override
  String get inboxNoMedia => 'এখনো কোনো ছবি বা ভিডিও নেই';
  @override
  String get inboxLinkCopied => 'লিংক কপি হয়েছে';
  @override
  String get inboxViewOnly =>
      'এই চ্যাট দেখতে পারবেন, কিন্তু মেসেজ পাঠানোর অনুমতি আপনার নেই।';
  @override
  String get inboxOpenFailed => 'ফাইলটি খোলা যায়নি।';
  @override
  String get inboxVideoFailed => 'ভিডিওটি চালানো যায়নি।';
  @override
  String get inboxOpenExternally => 'বাইরে খুলুন';
  @override
  String inboxOrderCreatedId(String id) => 'অর্ডার $id তৈরি হয়েছে।';
  @override
  String inboxWaitingMinutes(int minutes) =>
      '${numText(minutes)} মিনিট অপেক্ষায়';
  @override
  String inboxWaitingHours(int hours) => '${numText(hours)} ঘণ্টা অপেক্ষায়';

  @override
  String get helpPrintingTitle => 'সাহায্য — প্রিন্টিং';
  @override
  String get helpIosTitle => 'আইওএস প্রিন্টার';
  @override
  String get helpIosBody =>
      'আইওএস-এ সাধারণ ব্লুটুথ ক্লাসিক (SPP) প্রিন্টার ব্যবহার '
      'করা যায় না — এটি অ্যাপলের প্ল্যাটফর্ম সীমাবদ্ধতা, কোনো '
      'অ্যাপই এর সমাধান করতে পারে না। আইওএস-এ BLE অথবা '
      'MFi-সার্টিফায়েড প্রিন্টার লাগবে।';
  @override
  String get helpAndroidTitle => 'অ্যান্ড্রয়েড প্রিন্টার';
  @override
  String get helpAndroidBody =>
      'অ্যান্ড্রয়েডে ব্লুটুথ ক্লাসিক (SPP), BLE এবং '
      'ওয়াই-ফাই/নেটওয়ার্ক প্রিন্টার — সবই ব্যবহার করা যায়।';
  @override
  String get helpConnectTitle => 'প্রিন্টার কানেক্ট হচ্ছে না';
  @override
  String get helpConnectBody =>
      '${numText(1)}. প্রিন্টার চালু আছে এবং কাছাকাছি আছে কি না দেখুন।\n'
      '${numText(2)}. ফোনের ব্লুটুথ সেটিংস থেকে প্রিন্টারটি ভুলে গিয়ে (Forget) আবার পেয়ার করুন।\n'
      '${numText(3)}. আইওএস-এ প্রিন্টারটি BLE অথবা MFi কি না নিশ্চিত করুন — শুধু ক্লাসিক প্রিন্টার কখনোই দেখা যাবে না।\n'
      '${numText(4)}. আবার প্রিন্ট চেষ্টা করুন — প্রিন্ট না হলেও প্যাকিং আটকায় না।';
  @override
  String get helpReprintTitle => 'আবার প্রিন্ট';
  @override
  String get helpReprintBody =>
      'স্টিকার প্রিন্ট না হলে অর্ডার পেজ অথবা প্রিন্টার সেটিংস '
      'থেকে আবার প্রিন্ট করুন। প্রিন্ট না হলেও প্যাকিং সফল হয়।';
  @override
  String get helpDesktopTitle => 'ডেস্কটপ (Windows/macOS)';
  @override
  String get helpDesktopBody =>
      'ডেস্কটপে নেটওয়ার্ক (ওয়াই-ফাই/ইথারনেট TCP) প্রিন্টার কাজ করে। '
      'macOS-এ ব্লুটুথ (BLE) স্ক্যান কাজ করে; Windows-এ এই অ্যাপে '
      'ব্লুটুথ প্রিন্টার খোঁজা যায় না — সেখানে নেটওয়ার্ক প্রিন্টার '
      'ব্যবহার করুন। USB প্রিন্টার ও সিস্টেম প্রিন্ট স্পুলার এখনো '
      'চলবে না — USB দরকার হলে ফোন থেকে ব্লুটুথে প্রিন্ট করুন অথবা '
      'নেটওয়ার্ক প্রিন্টার ব্যবহার করুন।\n\n'
      'USB বারকোড স্ক্যানার সরাসরি কাজ করে: এটি কিবোর্ডের মতো '
      'টাইপ করে — কিউ বা অর্ডার পেজে কোনো ফিল্ডে ট্যাপ না করেই '
      'স্ক্যান করুন। Ctrl+1..9 দিয়ে সেকশনে যান। কিউতে উপরে/নিচে '
      'অ্যারো কী দিয়ে যান এবং Enter চেপে হাইলাইট করা অর্ডার খুলুন। '
      'চওড়া উইন্ডোতে কিউ ও অর্ডার পাশাপাশি দেখা যায়।';

  @override
  String get couldNotStart => 'EcoMate চালু করা যায়নি';
  @override
  String get couldNotStartHint =>
      'অ্যাপটি বন্ধ করে আবার খুলুন। বারবার এমন হলে সাপোর্টে জানান।';

  @override
  String get staffPerfTitle => 'স্টাফ পারফরম্যান্স';
  @override
  String get staffPerfMyTitle => 'আমার পারফরম্যান্স';
  @override
  String get staffPerfMyNoActivity => 'এই সময়ে আপনার কোনো কাজ নেই';
  @override
  String get staffPerf7Days => '৭ দিন';
  @override
  String get staffPerf30Days => '৩০ দিন';
  @override
  String get staffPerfThisMonth => 'এই মাস';
  @override
  String get staffPerfHandled => 'হ্যান্ডল করা';
  @override
  String get staffPerfConversationsHandled => 'হ্যান্ডল করা কনভারসেশন';
  @override
  String get staffPerfReplies => 'রিপ্লাই';
  @override
  String get staffPerfFirstReply => 'প্রথম রিপ্লাই';
  @override
  String get staffPerfHandlingTime => 'হ্যান্ডলিং সময়';
  @override
  String get staffPerfWaitingNow => 'এখন অপেক্ষায়';
  @override
  String get staffPerfLongestWaiting => 'সবচেয়ে বেশি অপেক্ষা';
  @override
  String get staffPerfNoActivity => 'এই সময়ে স্টাফদের কোনো কাজ নেই';
  @override
  String get staffPerfShowMore => 'আরো দেখুন';
  @override
  String get staffPerfAvgReply => 'গড় রিপ্লাই';
  @override
  String get inboxResponseExperience => 'রেসপন্স অভিজ্ঞতা';
  @override
  String get staffPerfFastestReply => 'সবচেয়ে দ্রুত রিপ্লাই';
  @override
  String get staffPerfSlowestReply => 'সবচেয়ে ধীর রিপ্লাই';
  @override
  String get staffPerfReplyTime => 'রিপ্লাইয়ের সময়';

  @override
  String get staffPerfMedian => 'মিডিয়ান';

  @override
  String get staffPerfSlaBreach => 'SLA ব্রিচ';

  @override
  String get staffPerfBusinessHours => 'ব্যবসার সময়';
}
