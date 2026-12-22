# Go version and deprecations

Models learn from older code. The project's version decides what is current.

1. Read `go` and `toolchain` in `go.mod`. If that version is newer than you know well, read its release notes at `https://go.dev/doc/go1.N` before judging the code.
2. From Go 1.26, run `go fix -diff ./...`. It prints what the toolchain would modernize for the module's version, changes nothing and exits 1 when it finds something. Report only lines the change touches.
3. Use the project's Staticcheck `SA1019` result for deprecated APIs. Without it, read the `Deprecated:` comments of the APIs the diff calls and record the automated check as unavailable.
4. For a replacement, read the documentation of the pinned dependency version and check compatibility before recommending it.

`govulncheck` answers another question: whether a known vulnerability is reachable. An outdated version alone is not a vulnerability.
