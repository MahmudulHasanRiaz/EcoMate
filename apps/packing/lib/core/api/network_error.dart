// Platform split for dart:io network errors: SocketException /
// HttpException do not exist on web, so api_client.dart must not
// import dart:io unconditionally.
export 'network_error_stub.dart'
    if (dart.library.io) 'network_error_io.dart';
