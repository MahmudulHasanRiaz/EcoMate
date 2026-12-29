import 'package:ecomate_packing/core/auth/session_store.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../fakes/fake_secure_storage.dart';

void main() {
  late SessionStore store;
  late MockSecureStorage storage;

  setUp(() {
    storage = newMapBackedSecureStorage();
    store = SessionStore(storage: storage);
  });

  test('session cookie round-trip keeps name and value', () async {
    expect(await store.getSessionCookie(), isNull);

    await store.saveSessionCookie(
      const SessionCookie(name: SessionCookie.plainName, value: 'tok-abc-123'),
    );
    final cookie = await store.getSessionCookie();
    expect(cookie?.value, 'tok-abc-123');
    expect(cookie?.name, SessionCookie.plainName);

    await store.clearSessionCookie();
    expect(await store.getSessionCookie(), isNull);
  });

  test('a value stored by a pre-fix build reads back under the secure name', () async {
    // Pre-fix builds stored only the value (key below is the stored
    // value key); the auth host always uses secure cookies, so the
    // name defaults to the secure one and the old session self-heals.
    await storage.write(key: 'better_auth_session_token', value: 'tok-old');
    final cookie = await store.getSessionCookie();
    expect(cookie?.value, 'tok-old');
    expect(cookie?.name, SessionCookie.secureName);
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

  test('cookie + org reads are cached after first load', () async {
    // Send-path latency: every HTTP call reads cookie + org (twice)
    // before writing to the socket. After the first load those must
    // come from memory, not secure storage — proven by mutating
    // storage behind the store's back and still reading the mirror.
    await store.saveSessionCookie(
      const SessionCookie(name: SessionCookie.plainName, value: 'tok-1'),
    );
    await store.saveActiveOrg(id: 'org-1', name: 'Canary Store');
    expect((await store.getSessionCookie())?.value, 'tok-1');
    expect((await store.getActiveOrg())?.id, 'org-1');

    await storage.write(key: 'better_auth_session_token', value: 'tok-2');
    await storage.write(key: 'active_org_id', value: 'org-2');
    expect((await store.getSessionCookie())?.value, 'tok-1');
    expect((await store.getActiveOrg())?.id, 'org-1');

    // Save/clear through the store still take effect immediately.
    await store.saveSessionCookie(
      const SessionCookie(name: SessionCookie.plainName, value: 'tok-3'),
    );
    expect((await store.getSessionCookie())?.value, 'tok-3');
    await store.clearActiveOrg();
    expect(await store.getActiveOrg(), isNull);
  });

  test('clearAll wipes cookie, org and user', () async {
    await store.saveSessionCookie(
      const SessionCookie(name: SessionCookie.plainName, value: 'tok'),
    );
    await store.saveActiveOrg(id: 'org-1', name: 'Canary Store');
    await store.saveUser(email: 'packer@example.com');

    await store.clearAll();

    expect(await store.getSessionCookie(), isNull);
    expect(await store.getActiveOrg(), isNull);
    expect(await store.getUser(), isNull);
  });
}
