---
"@nicia-ai/typegraph": minor
---

### Breaking

- `@nicia-ai/typegraph/backend` no longer exports the capability-bundle binders `bindCore`, `bindExtra`, `bindExtraIfReachable`, `batchPointReadMembers`, `claimsMembers`, `contributionHealthMembers`, `endpointSetReadMembers`, `recordedRevisionOriginsMembers`, `statementExecutionMembers` and `uniqueSidecarBatchMembers`, or the `BundleBinding` and `PartialBundleBinding` types and their `BUNDLE_BINDING` brand symbol. They are how the Store consumes a backend's port, not part of a backend's contract. To check that a backend satisfies a capability bundle, use `resolveBundle` with `CAPABILITY_BUNDLES` or a named bundle definition; both stay exported.

### Internal

- Capability bundle bindings dispatch through the statement facade. A member that is present but not a function is reported as missing when the binding is made.
