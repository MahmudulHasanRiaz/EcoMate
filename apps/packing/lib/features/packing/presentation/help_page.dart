/// Help page: printer limits and retry/reprint guidance, in Bangla +
/// English (ARCHITECTURE.md §5.5).
library;

import 'package:flutter/foundation.dart'
    show defaultTargetPlatform, kIsWeb;
import 'package:material_ui/material_ui.dart';

import '../../../shared/widgets/desktop_content.dart';
import 'packing_tokens.dart';

class HelpPage extends StatelessWidget {
  const HelpPage({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: PackingTokens.background(context),
      appBar: AppBar(title: const Text('Help — Printing')),
      body: ListView(
        padding: EdgeInsets.fromLTRB(
          PackingTokens.padding + desktopGutter(context),
          PackingTokens.padding,
          PackingTokens.padding + desktopGutter(context),
          PackingTokens.padding,
        ),
        children: _orderedSections(),
      ),
    );
  }

  /// The section for THIS platform first; the rest follow.
  List<Widget> _orderedSections() {
    const sections = <Widget>[
          _HelpSection(
            title: 'iOS printers / আইওএস প্রিন্টার',
            body: 'iOS cannot reach generic Bluetooth Classic (SPP) '
                'printers — this is an Apple platform limit, and no app '
                'can work around it. On iOS you need a BLE (Bluetooth Low '
                'Energy) or MFi-certified printer.\n\n'
                'আইওএস-এ সাধারণ Bluetooth Classic (SPP) প্রিন্টার ব্যবহার '
                'করা যায় না — এটি অ্যাপলের প্ল্যাটফর্ম সীমাবদ্ধতা, কোনো '
                'অ্যাপই এর সমাধান করতে পারে না। আইওএস-এ BLE অথবা '
                'MFi-সার্টিফায়েড প্রিন্টার লাগবে।',
          ),
          _HelpSection(
            title: 'Android printers / অ্যান্ড্রয়েড প্রিন্টার',
            body: 'Android can use Bluetooth Classic (SPP), BLE, and '
                'Wi-Fi/network printers.\n\n'
                'অ্যান্ড্রয়েডে Bluetooth Classic (SPP), BLE এবং '
                'ওয়াই-ফাই/নেটওয়ার্ক প্রিন্টার — সবই ব্যবহার করা যায়।',
          ),
          _HelpSection(
            title: 'Printer will not connect / প্রিন্টার কানেক্ট হচ্ছে না',
            body: '1. Check the printer is on and in range.\n'
                '2. Forget the printer in the phone Bluetooth settings and pair it again.\n'
                '3. On iOS, confirm the printer is BLE or MFi — a Classic-only printer will never appear.\n'
                '4. Try the Reprint action — a failed print never blocks packing.\n\n'
                '১. প্রিন্টার চালু আছে এবং কাছাকাছি আছে কি না দেখুন।\n'
                '২. ফোনের Bluetooth সেটিংস থেকে প্রিন্টারটি ভুলে গিয়ে (Forget) আবার পেয়ার করুন।\n'
                '৩. আইওএস-এ প্রিন্টারটি BLE অথবা MFi কি না নিশ্চিত করুন — Classic-শুধু প্রিন্টার কখনোই দেখা যাবে না।\n'
                '৪. Reprint চেষ্টা করুন — প্রিন্ট ব্যর্থ হলেও প্যাকিং আটকায় না।',
          ),
          _HelpSection(
            title: 'Reprint / আবার প্রিন্ট',
            body: 'If a sticker did not print, use Reprint from the order '
                'page or from Printer settings. Packing always succeeds '
                'even when printing fails.\n\n'
                'স্টিকার প্রিন্ট না হলে অর্ডার পেজ অথবা Printer settings '
                'থেকে Reprint করুন। প্রিন্ট ব্যর্থ হলেও প্যাকিং সফল হয়।',
          ),
          _HelpSection(
            title: 'Desktop (Windows/macOS) / ডেস্কটপ',
            body: 'Network (Wi-Fi/Ethernet TCP) printers work on desktop. '
                'Bluetooth (BLE) scanning works on macOS; on Windows '
                'Bluetooth printer discovery is not available in this '
                'app — use a network printer there. '
                'USB printers and the system print spooler are NOT '
                'supported yet — if you need USB, print from a phone over '
                'Bluetooth, or use a network printer.\n\n'
                'USB barcode scanners work out of the box: they type like '
                'a keyboard, so scan on the Queue or order page without '
                'tapping a field first. Press Ctrl+1..9 to jump between '
                'sections. On wide windows the queue and the order sit '
                'side by side.\n\n'
                'ডেস্কটপে নেটওয়ার্ক (Wi-Fi/Ethernet TCP) প্রিন্টার কাজ করে। '
                'USB প্রিন্টার ও সিস্টেম প্রিন্ট স্পুলার এখনো সমর্থিত নয় — '
                'USB দরকার হলে ফোন থেকে Bluetooth-এ প্রিন্ট করুন অথবা '
                'নেটওয়ার্ক প্রিন্টার ব্যবহার করুন।\n\n'
                'USB বারকোড স্ক্যানার সরাসরি কাজ করে: এটি কিবোর্ডের মতো '
                'টাইপ করে — Queue বা অর্ডার পেজে কোনো ফিল্ডে ট্যাপ না '
                'করেই স্ক্যান করুন। Ctrl+1..9 দিয়ে সেকশনে যান। চওড়া '
                'উইন্ডোতে কিউ ও অর্ডার পাশাপাশি দেখা যায়।',
          ),
    ];
    if (kIsWeb) return sections;
    final first = switch (defaultTargetPlatform) {
      TargetPlatform.iOS => 0,
      TargetPlatform.android => 1,
      TargetPlatform.windows || TargetPlatform.macOS => 4,
      _ => -1,
    };
    if (first <= 0) return sections;
    return [sections[first], ...sections.where((s) => s != sections[first])];
  }
}

class _HelpSection extends StatelessWidget {
  const _HelpSection({required this.title, required this.body});

  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    return Card(
      color: PackingTokens.card(context),
      margin: const EdgeInsets.only(bottom: PackingTokens.padding),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PackingTokens.radius),
      ),
      child: Padding(
        padding: const EdgeInsets.all(PackingTokens.padding),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              title,
              style: TextStyle(
                fontWeight: FontWeight.bold,
                color: PackingTokens.text(context),
              ),
            ),
            const SizedBox(height: PackingTokens.gap),
            Text(
              body,
              style: TextStyle(color: PackingTokens.text(context)),
            ),
          ],
        ),
      ),
    );
  }
}
