import 'app/app_flavor.dart';
import 'app/bootstrap.dart';

/// Default entry point: EcoMate Packing, the existing installed app.
/// Other apps use their own entry points (`main_ecomate.dart`,
/// `main_orders.dart`, `main_pos.dart`).
Future<void> main() => bootstrap(AppFlavor.packing);
