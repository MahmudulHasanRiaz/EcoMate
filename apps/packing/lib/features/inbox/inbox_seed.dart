import 'inbox_models.dart';

/// Phase 1 realistic seed data — clearly separated so Phase 2 swaps
/// this one file for the staging API/WS repository. Names, previews
/// and amounts are invented demo data, never real customers.
abstract final class InboxSeedData {
  static const List<String> savedReplies = <String>[
    'আসসালামু আলাইকুম! কিভাবে সাহায্য করতে পারি?',
    'ডেলিভারি চার্জ ঢাকার ভিতরে ৬০ টাকা, বাইরে ১২০ টাকা।',
    'আপনার অর্ডারটি কনফার্ম করা হয়েছে, ধন্যবাদ!',
    'Cash on delivery available all over Bangladesh.',
  ];

  static List<InboxConversation> conversations() => <InboxConversation>[
    const InboxConversation(
      id: 'c1',
      customerName: 'Ariful Islam',
      channel: InboxChannel.messenger,
      preview: 'ভাই, পাঞ্জাবিটা কি L সাইজে আছে?',
      waitingMinutes: 4,
      unread: 2,
      priority: InboxPriority.high,
      tags: <String>['VIP'],
      phone: '01712-345678',
      orderCount: 6,
      totalSpent: '৳18,450',
      lastOrderLabel: '#EM-1042 · Delivered',
      note: 'Prefers L size, cash on delivery.',
    ),
    const InboxConversation(
      id: 'c2',
      customerName: 'Nusrat Jahan',
      channel: InboxChannel.instagram,
      preview: 'Price ta koto apu?',
      waitingMinutes: 38,
      unread: 1,
      assigneeName: 'Rahim',
      phone: '01819-223344',
      orderCount: 2,
      totalSpent: '৳3,980',
      lastOrderLabel: '#EM-1031 · Delivered',
    ),
    const InboxConversation(
      id: 'c3',
      customerName: 'Tanvir Hasan',
      channel: InboxChannel.whatsapp,
      preview: 'Order ta confirm koren please',
      waitingMinutes: 65,
      unread: 3,
      priority: InboxPriority.urgent,
      phone: '01611-998877',
      orderCount: 0,
      totalSpent: '৳0',
      lastOrderLabel: '—',
    ),
    const InboxConversation(
      id: 'c4',
      customerName: 'Sharmin Akter',
      channel: InboxChannel.website,
      preview: 'Delivery pete koto din lagbe?',
      waitingMinutes: 12,
      unread: 0,
      assigneeName: 'Mim',
      phone: '01912-556677',
      orderCount: 3,
      totalSpent: '৳7,240',
      lastOrderLabel: '#EM-1048 · Shipped',
    ),
    const InboxConversation(
      id: 'c5',
      customerName: 'Rakibul Hasan',
      channel: InboxChannel.tiktok,
      preview: 'Live e dekha shirt tar link den',
      waitingMinutes: 95,
      unread: 1,
      phone: '01521-334455',
      orderCount: 1,
      totalSpent: '৳1,290',
      lastOrderLabel: '#EM-0997 · Delivered',
    ),
    const InboxConversation(
      id: 'c6',
      customerName: 'Fatema Begum',
      channel: InboxChannel.messenger,
      preview: 'ধন্যবাদ, প্রোডাক্টটা পেয়েছি ❤️',
      waitingMinutes: 0,
      unread: 0,
      assigneeName: 'Rahim',
      tags: <String>['Repeat'],
      phone: '01755-667788',
      orderCount: 9,
      totalSpent: '৳24,610',
      lastOrderLabel: '#EM-1050 · Delivered',
    ),
    const InboxConversation(
      id: 'c7',
      customerName: 'Imran Chowdhury',
      channel: InboxChannel.whatsapp,
      preview: 'Bkash e payment korechi, check koren',
      waitingMinutes: 22,
      unread: 2,
      typing: true,
      phone: '01303-112233',
      orderCount: 4,
      totalSpent: '৳9,870',
      lastOrderLabel: '#EM-1044 · Processing',
    ),
    const InboxConversation(
      id: 'c8',
      customerName: 'Sabbir Ahmed',
      channel: InboxChannel.instagram,
      preview: 'Exchange kora jabe ki?',
      waitingMinutes: 140,
      unread: 1,
      priority: InboxPriority.high,
      phone: '01842-990011',
      orderCount: 2,
      totalSpent: '৳4,560',
      lastOrderLabel: '#EM-1019 · Delivered',
    ),
  ];

  static Map<String, List<InboxMessage>> messages() =>
      <String, List<InboxMessage>>{
        'c1': <InboxMessage>[
          const InboxMessage(
            id: 'm1',
            conversationId: 'c1',
            body: 'আসসালামু আলাইকুম ভাই',
            fromCustomer: true,
            timeLabel: '10:12',
          ),
          const InboxMessage(
            id: 'm2',
            conversationId: 'c1',
            body: 'ওয়ালাইকুম আসসালাম! কিভাবে সাহায্য করতে পারি?',
            fromCustomer: false,
            timeLabel: '10:13',
            status: InboxMessageStatus.seen,
          ),
          const InboxMessage(
            id: 'm3',
            conversationId: 'c1',
            body: 'সাদা পাঞ্জাবিটা কি L সাইজে আছে?',
            fromCustomer: true,
            timeLabel: '10:15',
            reactions: <String>['❤️'],
          ),
          const InboxMessage(
            id: 'm4',
            conversationId: 'c1',
            body: 'জি ভাই, L সাইজ available আছে। অর্ডার করবেন?',
            fromCustomer: false,
            timeLabel: '10:16',
            status: InboxMessageStatus.seen,
            quote: 'সাদা পাঞ্জাবিটা কি L সাইজে আছে?',
          ),
          const InboxMessage(
            id: 'm5',
            conversationId: 'c1',
            body: 'ভাই, পাঞ্জাবিটা কি L সাইজে আছে?',
            fromCustomer: true,
            timeLabel: '10:21',
          ),
          const InboxMessage(
            id: 'm6',
            conversationId: 'c1',
            body: '',
            fromCustomer: true,
            timeLabel: '10:22',
            isVoice: true,
            voiceSeconds: 14,
          ),
        ],
        'c2': <InboxMessage>[
          const InboxMessage(
            id: 'm21',
            conversationId: 'c2',
            body: 'Price ta koto apu?',
            fromCustomer: true,
            timeLabel: '09:47',
          ),
        ],
        'c3': <InboxMessage>[
          const InboxMessage(
            id: 'm31',
            conversationId: 'c3',
            body: 'Order ta confirm koren please',
            fromCustomer: true,
            timeLabel: '09:20',
          ),
          const InboxMessage(
            id: 'm32',
            conversationId: 'c3',
            body: '',
            fromCustomer: true,
            timeLabel: '09:21',
            isImage: true,
          ),
        ],
      };

  /// Fallback thread for seed conversations without scripted
  /// messages: one customer message from the preview.
  static List<InboxMessage> threadFor(InboxConversation c) {
    return messages()[c.id] ??
        <InboxMessage>[
          InboxMessage(
            id: '${c.id}-seed',
            conversationId: c.id,
            body: c.preview,
            fromCustomer: true,
            timeLabel: '—',
          ),
        ];
  }
}
