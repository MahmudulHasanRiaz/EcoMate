import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:mocktail/mocktail.dart';

class MockSecureStorage extends Mock implements FlutterSecureStorage {}

/// A [MockSecureStorage] backed by an in-memory map, so tests exercise
/// the real [SessionStore] without touching real secure storage.
MockSecureStorage newMapBackedSecureStorage() {
  final values = <String, String?>{};
  final storage = MockSecureStorage();

  when(() => storage.read(key: any(named: 'key'))).thenAnswer((invocation) async {
    final key = invocation.namedArguments[#key] as String;
    return values[key];
  });
  when(
    () => storage.write(key: any(named: 'key'), value: any(named: 'value')),
  ).thenAnswer((invocation) async {
    final key = invocation.namedArguments[#key] as String;
    final value = invocation.namedArguments[#value] as String?;
    if (value == null) {
      values.remove(key);
    } else {
      values[key] = value;
    }
  });
  when(() => storage.delete(key: any(named: 'key'))).thenAnswer((invocation) async {
    final key = invocation.namedArguments[#key] as String;
    values.remove(key);
  });
  when(() => storage.deleteAll()).thenAnswer((_) async {
    values.clear();
  });
  return storage;
}
