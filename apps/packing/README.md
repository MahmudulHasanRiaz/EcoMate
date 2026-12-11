# EcoMate apps (Flutter)

One codebase builds four apps for Android, iOS, Windows, macOS and Web:

| App | Entry point | Flavour/scheme | Modules |
| --- | --- | --- | --- |
| EcoMate | `lib/main_ecomate.dart` | `ecomate` | Packing, Orders, POS |
| EcoMate Packing | `lib/main_packing.dart` | `packing` | Packing |
| EcoMate Order Management | `lib/main_orders.dart` | `orders` | Orders |
| EcoMate POS | `lib/main_pos.dart` | `pos` | POS |

`lib/main.dart` defaults to EcoMate Packing (the existing installed
app; Android `com.ecomate.ecomate_packing`, iOS/macOS
`com.ecomate.ecomatePacking` — unchanged).

Examples:

```sh
flutter run --flavor packing -t lib/main_packing.dart
flutter build apk --release --flavor pos -t lib/main_pos.dart
flutter build ios --release --no-codesign --flavor orders -t lib/main_orders.dart
flutter build macos --release --flavor ecomate -t lib/main_ecomate.dart
ECOMATE_BINARY_NAME=EcoMate-POS ECOMATE_PRODUCT_NAME="EcoMate POS" \
  flutter build windows --release -t lib/main_pos.dart
flutter build web --release -t lib/main_ecomate.dart --base-href /ecomate/
```

After login + store selection, module access is checked against the
backend (effective permissions + tenant package features).
Unauthorised users see a no-access screen, never module content.
