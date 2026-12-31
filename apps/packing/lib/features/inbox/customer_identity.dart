/// Customer identity (Boss 2026-12-31): ONE customer, MANY
/// platform accounts — same platform included. Every account
/// keeps its own conversation; opening the profile from any
/// linked account shows the same organized customer: canonical
/// profile, order report, and every linked account. Link/unlink
/// moves only this account's link, never merges conversations.
///
/// Wire: `GET/POST/DELETE /inbox/conversations/{id}/customer[/link]`
/// + `GET /inbox/customer-search` (Rust customer_identity.rs).
library;

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../core/api/inbox_api.dart';
import '../../core/l10n/app_strings.dart';
import 'customer_avatar.dart';
import 'inbox_cache.dart';

class CustomerAccount {
  const CustomerAccount({
    required this.conversationId,
    required this.channel,
    this.customerName = '',
    this.customerPhone = '',
    this.profilePictureUrl,
    this.avatarSeed,
    this.accountName = '',
    this.entityName = '',
    this.entityUsername = '',
    this.unreadCount = 0,
    this.linked = false,
    this.isCurrent = false,
  });

  final String conversationId;
  final String channel;
  final String customerName;
  final String customerPhone;
  final String? profilePictureUrl;
  final String? avatarSeed;
  final String accountName;
  final String entityName;
  final String entityUsername;
  final int unreadCount;
  final bool linked;
  final bool isCurrent;

  String get sourceLabel {
    final source = entityName.isNotEmpty ? entityName : accountName;
    final detail = entityUsername.isNotEmpty
        ? '@$entityUsername'
        : customerPhone;
    if (source.isEmpty) return detail;
    if (detail.isEmpty) return source;
    return '$source · $detail';
  }
}

class CustomerIdentity {
  const CustomerIdentity({
    this.customerId,
    this.linked = false,
    this.matchedBy,
    this.name = '',
    this.phone = '',
    this.email = '',
    this.address = '',
    this.totalOrders = 0,
    this.deliveredOrders = 0,
    this.returnedOrders = 0,
    this.totalSpent = 0,
    this.totalConversations = 0,
    this.accounts = const <CustomerAccount>[],
  });

  final String? customerId;
  final bool linked;

  /// 'linked' | 'phone' (suggested match) | null.
  final String? matchedBy;
  final String name;
  final String phone;
  final String email;
  final String address;
  final int totalOrders;
  final int deliveredOrders;
  final int returnedOrders;
  final num totalSpent;
  final int totalConversations;
  final List<CustomerAccount> accounts;
}

String _s(Object? v) => v is String ? v.trim() : '';
int _i(Object? v) => v is num ? v.toInt() : int.tryParse('${v ?? ''}') ?? 0;
num _n(Object? v) => v is num ? v : num.tryParse('${v ?? ''}') ?? 0;
Map<String, dynamic> _m(Object? v) =>
    v is Map ? Map<String, dynamic>.from(v) : const <String, dynamic>{};

CustomerAccount parseCustomerAccount(Map<String, dynamic> json) {
  return CustomerAccount(
    conversationId: _s(json['conversationId']).isNotEmpty
        ? _s(json['conversationId'])
        : _s(json['id']),
    channel: _s(json['channel']),
    customerName: _s(json['customerName']),
    customerPhone: _s(json['customerPhone']),
    profilePictureUrl: _s(json['profilePictureUrl']).isEmpty
        ? null
        : _s(json['profilePictureUrl']),
    avatarSeed: _s(json['avatarSeed']).isEmpty ? null : _s(json['avatarSeed']),
    accountName: _s(json['accountName']),
    entityName: _s(json['entityName']),
    entityUsername: _s(json['entityUsername']),
    unreadCount: _i(json['unreadCount']),
    linked: json['linked'] == true || _s(json['customerId']).isNotEmpty,
    isCurrent: json['isCurrent'] == true,
  );
}

CustomerIdentity parseCustomerIdentity(Map<String, dynamic> json) {
  final customer = _m(json['customer']);
  final accounts = json['accounts'];
  return CustomerIdentity(
    customerId: _s(json['customerId']).isEmpty
        ? (_s(customer['id']).isEmpty ? null : _s(customer['id']))
        : _s(json['customerId']),
    linked: json['linked'] == true,
    matchedBy: _s(json['matchedBy']).isEmpty ? null : _s(json['matchedBy']),
    name: _s(customer['name']),
    phone: _s(customer['phone']),
    email: _s(customer['email']),
    address: _s(customer['address']),
    totalOrders: _i(json['totalOrders']),
    deliveredOrders: _i(json['deliveredOrders']),
    returnedOrders: _i(json['returnedCancelledFailed']),
    totalSpent: _n(json['totalSpent']),
    totalConversations: _i(json['totalConversations']),
    accounts: accounts is List
        ? accounts
              .whereType<Map>()
              .map((a) => parseCustomerAccount(Map<String, dynamic>.from(a)))
              .where((a) => a.conversationId.isNotEmpty)
              .toList(growable: false)
        : const <CustomerAccount>[],
  );
}

/// BD mobile check for the new-customer form (01[3-9] + 8 digits,
/// +880/880 prefixes accepted).
bool validBdMobile(String raw) {
  final digits = raw.replaceAll(RegExp(r'[^0-9+]'), '');
  final local = digits.startsWith('+880')
      ? '0${digits.substring(4)}'
      : digits.startsWith('880')
      ? '0${digits.substring(3)}'
      : digits;
  return RegExp(r'^01[3-9]\d{8}$').hasMatch(local);
}

String channelLabelOf(String channel) => switch (channel.toUpperCase()) {
  'MESSENGER' => 'Messenger',
  'INSTAGRAM' => 'Instagram',
  'WHATSAPP' => 'WhatsApp',
  'TIKTOK' => 'TikTok',
  'WEBSITE' => 'Website',
  _ => channel,
};

/// Profile-preview identity block: report + all accounts +
/// link/unlink. Self-fetching so the panel stays one insert;
/// absent/error = hidden, never faked.
class CustomerIdentitySection extends StatefulWidget {
  const CustomerIdentitySection({
    super.key,
    required this.api,
    required this.conversationId,
    this.onOpenConversation,
    this.orgKey = '',
  });

  final InboxApi api;
  final String conversationId;

  /// Tenant scope for the offline identity cache.
  final String orgKey;
  final void Function(String conversationId)? onOpenConversation;

  @override
  State<CustomerIdentitySection> createState() =>
      _CustomerIdentitySectionState();
}

class _CustomerIdentitySectionState extends State<CustomerIdentitySection> {
  CustomerIdentity? _identity;
  bool _busy = false;
  bool _searchOpen = false;
  final TextEditingController _query = TextEditingController();
  Timer? _debounce;
  List<Map<String, dynamic>> _foundCustomers = const [];
  List<CustomerAccount> _foundAccounts = const [];

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _query.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    // Cache-first profile: last-known identity paints instantly
    // offline/slow; server delta replaces it in place.
    final cached = await InboxCache.loadIdentity(
      widget.orgKey,
      widget.conversationId,
    );
    if (mounted && cached != null && _identity == null) {
      setState(() => _identity = parseCustomerIdentity(cached));
    }
    try {
      final json = await widget.api.customerIdentity(widget.conversationId);
      if (!mounted) return;
      setState(() => _identity = parseCustomerIdentity(json));
      unawaited(
        InboxCache.saveIdentity(widget.orgKey, widget.conversationId, json),
      );
    } catch (_) {
      // Identity is additive: cached/panel facts stay visible.
    }
  }

  Future<void> _run(
    Future<Map<String, dynamic>> Function() action,
    String done,
  ) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final json = await action();
      if (!mounted) return;
      setState(() {
        _identity = parseCustomerIdentity(json);
        _searchOpen = false;
      });
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(done)));
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(context.strings.inboxSendFailed)));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// Boss 2027-01-01: New customer opens a real form — name
  /// defaulted from the account (editable) + phone mandatory —
  /// so a real customer-list record is created and linked.
  /// Unlink only ever shows for that real linked customer.
  Future<void> _createCustomer(CustomerIdentity identity) async {
    final strings = context.strings;
    final current = identity.accounts.where((a) => a.isCurrent).firstOrNull;
    final name = TextEditingController(
      text: current?.customerName ?? identity.name,
    );
    final phone = TextEditingController(
      text: current?.customerPhone ?? identity.phone,
    );
    final formKey = GlobalKey<FormState>();
    final ok = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (sheetContext) => Padding(
        padding: EdgeInsets.fromLTRB(
          20,
          4,
          20,
          20 + MediaQuery.viewInsetsOf(sheetContext).bottom,
        ),
        child: Form(
          key: formKey,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              Text(
                strings.inboxNewCustomer,
                style: Theme.of(sheetContext).textTheme.titleLarge,
              ),
              const SizedBox(height: 16),
              TextFormField(
                controller: name,
                textCapitalization: TextCapitalization.words,
                decoration: InputDecoration(
                  labelText: strings.inboxCustomerName,
                  border: const OutlineInputBorder(),
                ),
                validator: (v) =>
                    (v ?? '').trim().isEmpty ? strings.inboxCustomerName : null,
              ),
              const SizedBox(height: 12),
              TextFormField(
                controller: phone,
                keyboardType: TextInputType.phone,
                decoration: InputDecoration(
                  labelText: strings.inboxPhone,
                  hintText: '01XXXXXXXXX',
                  border: const OutlineInputBorder(),
                ),
                validator: (v) => validBdMobile(v ?? '')
                    ? null
                    : strings.inboxCustomerPhoneRequired,
              ),
              const SizedBox(height: 16),
              FilledButton.icon(
                onPressed: () {
                  if (formKey.currentState?.validate() ?? false) {
                    Navigator.of(sheetContext).pop(true);
                  }
                },
                icon: const Icon(Icons.person_add_alt),
                label: Text(strings.inboxCreateCustomer),
              ),
            ],
          ),
        ),
      ),
    );
    if (ok != true || !mounted) return;
    await _run(
      () => widget.api.linkCustomer(widget.conversationId, <String, dynamic>{
        'create': true,
        'name': name.text.trim(),
        'phone': phone.text.trim(),
      }),
      strings.inboxCustomerCreatedDone,
    );
  }

  void _search(String value) {
    _debounce?.cancel();
    if (value.trim().length < 2) {
      setState(() {
        _foundCustomers = const [];
        _foundAccounts = const [];
      });
      return;
    }
    _debounce = Timer(const Duration(milliseconds: 300), () async {
      try {
        final json = await widget.api.customerSearch(
          value.trim(),
          excludeConversationId: widget.conversationId,
        );
        if (!mounted) return;
        setState(() {
          final customers = json['customers'];
          _foundCustomers = customers is List
              ? customers
                    .whereType<Map>()
                    .map((c) => Map<String, dynamic>.from(c))
                    .toList(growable: false)
              : const [];
          final conversations = json['conversations'];
          _foundAccounts = conversations is List
              ? conversations
                    .whereType<Map>()
                    .map(
                      (a) => parseCustomerAccount(Map<String, dynamic>.from(a)),
                    )
                    .toList(growable: false)
              : const [];
        });
      } catch (_) {
        if (mounted) {
          setState(() {
            _foundCustomers = const [];
            _foundAccounts = const [];
          });
        }
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final identity = _identity;
    if (identity == null) return const SizedBox.shrink();
    final strings = context.strings;
    final theme = Theme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        // Name/phone already in the profile header above —
        // repeating them here was duplicate UI. Only contact
        // details the header does not show (email/address).
        if (identity.email.isNotEmpty || identity.address.isNotEmpty) ...[
          const SizedBox(height: 14),
          if (identity.email.isNotEmpty)
            Text(
              identity.email,
              style: theme.textTheme.bodyMedium?.copyWith(
                fontWeight: FontWeight.w600,
              ),
            ),
          if (identity.address.isNotEmpty)
            Text(identity.address, style: theme.textTheme.bodySmall),
        ],
        const SizedBox(height: 14),
        // ONE stat band for the whole profile (web gradient
        // token parity): the order-history section below must
        // not repeat Orders/Total spent as grey boxes.
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(20),
            gradient: LinearGradient(
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
              colors: <Color>[
                theme.colorScheme.primaryContainer,
                theme.colorScheme.primaryContainer.withValues(alpha: 0.45),
              ],
            ),
          ),
          child: Row(
            children: <Widget>[
              Expanded(
                child: _stat(
                  strings,
                  strings.inboxOrders,
                  strings.numText(identity.totalOrders),
                ),
              ),
              Expanded(
                child: _stat(
                  strings,
                  strings.inboxTotalSpent,
                  '৳${strings.digits(identity.totalSpent.toStringAsFixed(0))}',
                ),
              ),
              Expanded(
                child: _stat(
                  strings,
                  strings.inboxDelivered,
                  strings.numText(identity.deliveredOrders),
                ),
              ),
              Expanded(
                child: _stat(
                  strings,
                  strings.inboxReturned,
                  strings.numText(identity.returnedOrders),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 16),
        Text(
          '${strings.inboxAccounts} (${strings.numText(identity.accounts.length)})',
          style: theme.textTheme.labelLarge,
        ),
        const SizedBox(height: 6),
        for (final account in identity.accounts)
          ListTile(
            dense: true,
            contentPadding: EdgeInsets.zero,
            leading: CustomerAvatar(
              radius: 16,
              name: account.customerName.isEmpty
                  ? identity.name
                  : account.customerName,
              avatarSeed: account.avatarSeed,
              profilePictureUrl: account.profilePictureUrl,
            ),
            title: Text(
              <String>[
                if (account.customerName.isNotEmpty) account.customerName,
                if (account.isCurrent) strings.inboxThisChat,
              ].join(' · '),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            subtitle: Text(
              <String>[
                channelLabelOf(account.channel),
                if (account.sourceLabel.isNotEmpty) account.sourceLabel,
                if (!account.linked) strings.inboxNotLinked,
              ].join(' · '),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            trailing: account.unreadCount > 0
                ? Badge(label: Text(strings.numText(account.unreadCount)))
                : null,
            onTap: account.isCurrent
                ? null
                : () => widget.onOpenConversation?.call(account.conversationId),
          ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: <Widget>[
            if (identity.matchedBy == 'phone' && identity.customerId != null)
              FilledButton.tonalIcon(
                onPressed: _busy
                    ? null
                    : () => _run(
                        () => widget.api.linkCustomer(widget.conversationId, {
                          'customerId': identity.customerId,
                        }),
                        strings.inboxLinkedDone,
                      ),
                icon: const Icon(Icons.link, size: 16),
                label: Text(strings.inboxLinkCustomer),
              ),
            OutlinedButton.icon(
              onPressed: _busy
                  ? null
                  : () => setState(() => _searchOpen = !_searchOpen),
              icon: const Icon(Icons.link, size: 16),
              label: Text(
                identity.linked
                    ? strings.inboxLinkAnotherAccount
                    : strings.inboxLinkCustomer,
              ),
            ),
            if (!identity.linked && identity.customerId == null)
              OutlinedButton.icon(
                onPressed: _busy ? null : () => _createCustomer(identity),
                icon: const Icon(Icons.person_add_alt, size: 16),
                label: Text(strings.inboxNewCustomer),
              ),
            if (identity.linked)
              OutlinedButton.icon(
                onPressed: _busy
                    ? null
                    : () => _run(
                        () => widget.api.unlinkCustomer(widget.conversationId),
                        strings.inboxUnlinkedDone,
                      ),
                icon: const Icon(Icons.link_off, size: 16),
                label: Text(strings.inboxUnlinkAccount),
              ),
          ],
        ),
        if (_searchOpen) ...[
          const SizedBox(height: 10),
          TextField(
            controller: _query,
            onChanged: _search,
            decoration: InputDecoration(
              hintText: strings.inboxLinkSearchHint,
              isDense: true,
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
              ),
            ),
          ),
          for (final customer in _foundCustomers)
            ListTile(
              dense: true,
              contentPadding: EdgeInsets.zero,
              title: Text(
                _s(customer['name']).isEmpty
                    ? _s(customer['phone'])
                    : _s(customer['name']),
              ),
              subtitle: Text(
                <String>[
                  strings.inboxCustomer,
                  if (_s(customer['phone']).isNotEmpty) _s(customer['phone']),
                ].join(' · '),
              ),
              onTap: _busy
                  ? null
                  : () => _run(
                      () => widget.api.linkCustomer(widget.conversationId, {
                        'customerId': _s(customer['id']),
                      }),
                      strings.inboxLinkedDone,
                    ),
            ),
          for (final account in _foundAccounts)
            ListTile(
              dense: true,
              contentPadding: EdgeInsets.zero,
              leading: CustomerAvatar(
                radius: 16,
                name: account.customerName,
                avatarSeed: account.avatarSeed,
                profilePictureUrl: account.profilePictureUrl,
              ),
              title: Text(
                account.customerName.isEmpty
                    ? account.customerPhone
                    : account.customerName,
              ),
              subtitle: Text(
                <String>[
                  channelLabelOf(account.channel),
                  if (account.sourceLabel.isNotEmpty) account.sourceLabel,
                ].join(' · '),
              ),
              onTap: _busy
                  ? null
                  : () => _run(
                      () => widget.api.linkCustomer(widget.conversationId, {
                        'conversationId': account.conversationId,
                      }),
                      strings.inboxLinkedDone,
                    ),
            ),
        ],
      ],
    );
  }

  Widget _stat(AppStrings strings, String label, String value) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          value,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(
            fontSize: 17,
            fontWeight: FontWeight.w800,
            letterSpacing: -0.3,
          ),
        ),
        const SizedBox(height: 2),
        Text(
          label,
          maxLines: 2,
          style: TextStyle(
            fontSize: 11,
            height: 1.15,
            color: Theme.of(context).colorScheme.onSurfaceVariant,
          ),
        ),
      ],
    );
  }
}
