---
"@nicia-ai/typegraph": patch
---

A bulk collection write now reads its input list once, when the call starts, and takes its refusals, the rows it writes and its transaction receipt count all from that one read. Before, `bulkUpsertById` on nodes and edges, and node `bulkDelete` and `bulkHardDelete`, counted the list's length at the call but wrote from a later read of it. An accessor on an item or an index that appended to the array while the call read it therefore made the call write a row its receipt did not count. Now an item appended during the call is neither written nor counted, on every node and edge bulk write method.
