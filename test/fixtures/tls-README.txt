TEST ONLY. Self-signed throwaway certificates used by src/http/connect-fetch.test.ts.
tls-localhost.*   : cert for DNS name "localhost" (valid when the client connects to https://localhost).
tls-wrong-name.*  : cert for "other.invalid", used to prove hostname verification still fails.
The private keys protect nothing. Regenerate with openssl req -x509 -newkey ec ... -addext subjectAltName=DNS:<name>.
