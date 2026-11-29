import 'package:ecomate_packing/core/auth/session_store.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../fakes/fake_secure_storage.dart';

void main() {
  late SessionStore store;

  setUp(() {
    store = SessionStore(storage: newMapBackedSecureStorage());
  });

  test('session cookie round-trip', () async {
    expect(await store.getSessionCookie(), isNull);

    await store.saveSessionCookie('tok-abc-123');
    expect(await store.getSessionCookie(), 'tok-abc-123');

    await store.clearSessionCookie();
    expect(await store.getSessionCookie(), isNull);
  });

  test('active org round-trip', () async {
    expect(await store.getActiveOrg(), isNull);

    await store.saveActiveOrg(
      id: 'org-1',
      name: 'Canary Store',
      host: 'canary.staging.faah.net',
      role: 'packing_assistant',
    );
    final org = await store.getActiveOrg();
    expect(org, isNotNull);
    expect(org!.id, 'org-1');
    expect(org.name, 'Canary Store');
    expect(org.host, 'canary.staging.faah.net');
    expect(org.role, 'packing_assistant');

    await store.clearActiveOrg();
    expect(await store.getActiveOrg(), isNull);
  });

  test('user round-trip', () async {
    expect(await store.getUser(), isNull);

    await store.saveUser(email: 'packer@example.com', name: 'Ana Packer');
    final user = await store.getUser();
    expect(user, isNotNull);
    expect(user!.email, 'packer@example.com');
    expect(user.name, 'Ana Packer');

    await store.clearUser();
    expect(await store.getUser(), isNull);
  });

  test('clearAll wipes cookie, org and user', () async {
    await store.saveSessionCookie('tok');
    await store.saveActiveOrg(id: 'org-1', name: 'Canary Store');
    await store.saveUser(email: 'packer@example.com');

    await store.clearAll();

    expect(await store.getSessionCookie(), isNull);
    expect(await store.getActiveOrg(), isNull);
    expect(await store.getUser(), isNull);
  });
}
