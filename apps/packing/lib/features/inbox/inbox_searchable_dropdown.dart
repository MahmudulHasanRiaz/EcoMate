import 'package:material_ui/material_ui.dart';

/// One selectable row in [InboxSearchableDropdown].
class InboxDropdownOption {
  const InboxDropdownOption({
    required this.value,
    required this.label,
    this.subtitle,
    this.searchText = '',
    this.leading,
  });

  final String value;
  final String label;
  final String? subtitle;

  /// Extra terms typing should match (channel name, email, …).
  final String searchText;
  final Widget? leading;

  bool matches(String query) {
    final q = query.trim().toLowerCase();
    if (q.isEmpty) return true;
    return label.toLowerCase().contains(q) ||
        (subtitle ?? '').toLowerCase().contains(q) ||
        searchText.toLowerCase().contains(q);
  }
}

/// Pure type-to-filter, unit-tested: every query token must match
/// label/subtitle/searchText (so "messenger shop" narrows to the
/// Messenger page named Shop).
List<InboxDropdownOption> filterDropdownOptions(
  List<InboxDropdownOption> options,
  String query,
) {
  final tokens = query
      .trim()
      .toLowerCase()
      .split(RegExp(r'\s+'))
      .where((t) => t.isNotEmpty)
      .toList(growable: false);
  if (tokens.isEmpty) return options;
  return options.where((o) => tokens.every(o.matches)).toList(growable: false);
}

/// Searchable dropdown (Boss round-7 filter): a closed field
/// showing the current selection; tap expands a search box +
/// scrollable option list inline (no nested sheet inside the
/// filter sheet), type to filter, tap to select and collapse.
/// Used for channel/page/account and for staff — long chip wraps
/// do not scale past a handful of pages/staff.
class InboxSearchableDropdown extends StatefulWidget {
  const InboxSearchableDropdown({
    super.key,
    required this.options,
    required this.selectedValue,
    required this.searchHint,
    required this.onSelected,
  });

  final List<InboxDropdownOption> options;
  final String selectedValue;
  final String searchHint;
  final ValueChanged<String> onSelected;

  @override
  State<InboxSearchableDropdown> createState() =>
      _InboxSearchableDropdownState();
}

class _InboxSearchableDropdownState extends State<InboxSearchableDropdown> {
  bool _open = false;
  String _query = '';
  final TextEditingController _search = TextEditingController();

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  InboxDropdownOption? get _selected {
    for (final o in widget.options) {
      if (o.value == widget.selectedValue) return o;
    }
    return widget.options.isEmpty ? null : widget.options.first;
  }

  void _toggle() {
    setState(() {
      _open = !_open;
      if (!_open) {
        _query = '';
        _search.clear();
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final selected = _selected;
    final visible = filterDropdownOptions(widget.options, _query);
    return Container(
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerLow,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(
          color: _open
              ? theme.colorScheme.primary.withValues(alpha: 0.55)
              : theme.colorScheme.outlineVariant,
        ),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          InkWell(
            key: const ValueKey<String>('dropdown-field'),
            onTap: _toggle,
            borderRadius: BorderRadius.circular(18),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
              child: Row(
                children: <Widget>[
                  if (selected?.leading != null) ...<Widget>[
                    selected!.leading!,
                    const SizedBox(width: 10),
                  ],
                  Expanded(
                    child: Text(
                      selected?.label ?? '',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 14.5,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  AnimatedRotation(
                    turns: _open ? 0.5 : 0,
                    duration: const Duration(milliseconds: 180),
                    child: Icon(
                      Icons.expand_more,
                      size: 20,
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (_open) ...<Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
              child: TextField(
                key: const ValueKey<String>('dropdown-search'),
                controller: _search,
                autofocus: true,
                onChanged: (v) => setState(() => _query = v),
                style: const TextStyle(fontSize: 14.5),
                decoration: InputDecoration(
                  hintText: widget.searchHint,
                  prefixIcon: const Icon(Icons.search, size: 19),
                  isDense: true,
                  filled: true,
                  fillColor: theme.colorScheme.surface,
                  contentPadding: const EdgeInsets.symmetric(vertical: 10),
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(999),
                    borderSide: BorderSide.none,
                  ),
                ),
              ),
            ),
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 264),
              child: Material(
                type: MaterialType.transparency,
                child: ListView.builder(
                  shrinkWrap: true,
                  padding: const EdgeInsets.only(bottom: 8),
                  itemCount: visible.length,
                  itemBuilder: (context, index) {
                    final option = visible[index];
                    final isSelected = option.value == widget.selectedValue;
                    return ListTile(
                      key: ValueKey<String>('dropdown-option-${option.value}'),
                      dense: true,
                      leading: option.leading,
                      title: Text(
                        option.label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 14.5,
                          fontWeight: isSelected
                              ? FontWeight.w700
                              : FontWeight.w500,
                        ),
                      ),
                      subtitle: option.subtitle == null
                          ? null
                          : Text(
                              option.subtitle!,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(fontSize: 12.5),
                            ),
                      trailing: isSelected
                          ? Icon(
                              Icons.check,
                              size: 18,
                              color: theme.colorScheme.primary,
                            )
                          : null,
                      onTap: () {
                        setState(() {
                          _open = false;
                          _query = '';
                          _search.clear();
                        });
                        widget.onSelected(option.value);
                      },
                    );
                  },
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
