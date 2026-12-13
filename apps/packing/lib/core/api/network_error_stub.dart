/// Web: no dart:io, so no IO network errors to recognise. Browser
/// fetch failures surface as http.ClientException, already mapped to
/// OfflineException by ApiClient.
bool isNetworkIoError(Object error) => false;
