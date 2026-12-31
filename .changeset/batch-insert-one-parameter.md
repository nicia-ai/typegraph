---
"@nicia-ai/typegraph": patch
---

Send the rows of a batch insert to PostgreSQL as one parameter

Batch creates and inserts bound every value of every row as a parameter of its own, so each call sent, parsed and planned a statement as long as the batch. On PostgreSQL the rows of nodes, edges and uniqueness claims now travel as one JSON parameter, and the statement has the same text for any number of rows. Creating 1,000 nodes in one call takes less than half as long. SQLite keeps binding values one by one.

The check that ends an atomic write of many nodes now joins the table to the list of written nodes. It used to spell one condition per node, which PostgreSQL took longer to plan than the write itself took to run.
