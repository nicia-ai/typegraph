---
"@nicia-ai/typegraph": patch
---

A cursor whose key value nests arrays or objects more than 1000 deep is now refused with the `ValidationError` any cursor not issued for the query gets, instead of escaping validation as a `RangeError` ("Maximum call stack size exceeded"): the validator walked a key of unknown type without a depth bound. A page whose row's key nests that deep refuses to issue a cursor for it (`CURSOR_KEY_UNREPRESENTABLE`), so no terminal issues a cursor its validation refuses.
