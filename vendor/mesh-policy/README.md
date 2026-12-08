# vendor/mesh-policy — the gateway evaluator

`wasm.js` is the mesh-policy evaluator from
[Meshtool/mesh-heartbeat](https://github.com/Meshtool/mesh-heartbeat) (`crates/mesh-policy-wasm`), compiled to
WebAssembly (`wasm32-wasip1`) and stored as base64 so it rides inside the single-file production bundle.
`manifest.json` says which build it is: sha256, size, source commit, toolchain and imports.
`src/gateway-policy.js` checks the bytes against the manifest before it loads them and refuses a mismatch.

It is the same Rust `evaluate()` the rest of the Mesh uses, not a port of it. It reads no clock, files or
network: the runtime passes `now` and the evidence. Its five imports are WASI functions the runtime
supplies in `src/gateway-policy.js`. `random_get` gets real entropy (it seeds hash maps), the environment
is empty, and `fd_write` only ever carries a panic message, which is dropped.

## Updating it

```sh
# in mesh-heartbeat, at a commit
bash ops/build-policy-wasm.sh /tmp/mesh-policy
# here
node tools/vendor-mesh-policy.mjs /tmp/mesh-policy
```

The script refuses a module that doesn't match its manifest, or one built from uncommitted source.
`test/gateway-policy.test.js` checks the vendored bytes against the manifest and the import list.
