# Test fixtures

Files here are inputs for the test suite. None of them are real credentials.

Earlier commits in this repo's history added `tls-localhost.*.pem` and `tls-wrong-name.*.pem`. These were throwaway,
self-signed TLS key pairs, generated only for tests against a local server, and were later removed. They protect
nothing and were never used anywhere else. If GitHub secret scanning flags a private key in old commits, this is why.
Any new TLS fixture key must also be a throwaway self-signed test key, noted here.
