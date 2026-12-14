import 'dart:io';

/// Native: a socket or HTTP-layer failure means the request never
/// reached the server — treated as offline by ApiClient.
bool isNetworkIoError(Object error) =>
    error is SocketException ||
    error is HttpException ||
    error is TlsException;
