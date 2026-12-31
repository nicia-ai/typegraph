----------------------------- MODULE RecordedRead -----------------------------
(* A read pinned to a recorded anchor beside a writer that retires the anchor's
   graph origin and fills the graph again under another one.

   An anchor names the origin it was minted under. A revision number alone does
   not identify a history: after a clear the clock starts over, so the rows a
   later origin wrote answer to the same numbers. A read may only return rows
   its anchor's origin wrote.

   The read's statement carries the origin on each row it returns, taken from
   the snapshot the rows came from. A result without rows carries nothing, and
   some statements carry nothing at all. Such a read asks for the origin in a
   second statement, after the first. That is enough because an origin is a
   random value which never comes back: one that is current after the read was
   current during it, and during every statement before it: a read of several
   statements asks once, after the last.

   Origins are numbered in the order they were minted, the anchor's first. *)
EXTENDS Naturals
CONSTANT Mutant
VARIABLES
  origin,  \* the graph's current origin, 0 between a clear and the next mint
  minted,  \* how many origins were minted
  rows,    \* the origin whose history the relations hold, 0 when they are empty
  matches, \* the read's result has a row: "never", when the relations hold the
           \* row it looks for ("row"), or "always", as a count does
  read,    \* "new", "asking" for the origin, "returned" or "refused"
  carries, \* the read's statement carries the origin with its rows
  saw,     \* the origin whose history the read's snapshots held, the first
           \* that was not the anchor's if there was one
  early    \* the origin before the read, which only a mutant asks for
vars == <<origin, minted, rows, matches, read, carries, saw, early>>

Anchor == 1
Last == 3

TypeOK == /\ origin \in 0..Last /\ minted \in 1..Last /\ rows \in 0..Last
          /\ matches \in {"never", "row", "always"} /\ carries \in BOOLEAN
          /\ read \in {"new", "asking", "returned", "refused"}
          /\ saw \in 0..Last /\ early \in 0..Last

Init == /\ origin = Anchor /\ minted = 1 /\ rows = Anchor
        /\ matches \in {"never", "row", "always"} /\ carries \in BOOLEAN
        /\ read = "new" /\ saw = Anchor /\ early = Anchor

\* A clear deletes the origin with the rows, in one transaction.
Clear == /\ origin # 0 /\ minted < Last
         /\ origin' = 0 /\ rows' = 0
         /\ UNCHANGED <<minted, matches, read, carries, saw, early>>

\* The first write after a clear mints an origin and commits its row with it.
Refill == /\ origin = 0
          /\ minted' = minted + 1
          /\ origin' = IF Mutant = "an-origin-returns" THEN Anchor ELSE minted'
          /\ rows' = minted'
          /\ UNCHANGED <<matches, read, carries, saw, early>>

Judge(seen) == IF seen = Anchor THEN "returned" ELSE "refused"

\* The rows and the origin they carry come from one snapshot.
Found == matches = "always" \/ (matches = "row" /\ rows # 0)
Carried == IF Mutant = "an-earlier-origin" THEN early ELSE origin
Read == /\ read = "new"
        /\ saw' = rows
        /\ read' = CASE carries /\ Found -> Judge(Carried)
                     [] Mutant = "trusts-an-empty-read" /\ ~Found -> "returned"
                     [] Mutant = "refuses-an-empty-read" /\ ~Found -> "refused"
                     [] Mutant = "asks-before" -> Judge(early)
                     [] OTHER -> "asking"
        /\ UNCHANGED <<origin, minted, rows, matches, carries, early>>

\* A read whose statements carry nothing may take several.
ReadMore == /\ read = "asking" /\ ~carries
            /\ saw' = IF saw = Anchor THEN rows ELSE saw
            /\ UNCHANGED <<origin, minted, rows, matches, read, carries, early>>

Ask == /\ read = "asking"
       /\ read' = Judge(origin)
       /\ UNCHANGED <<origin, minted, rows, matches, carries, saw, early>>

Done == read \in {"returned", "refused"} /\ UNCHANGED vars

Next == Clear \/ Refill \/ Read \/ ReadMore \/ Ask \/ Done
Spec == Init /\ [][Next]_vars

\* What a read returns, also when it returns nothing, is its anchor's history.
ReadsItsOwnHistory == read = "returned" => saw = Anchor
\* A read is refused only when its anchor's origin was retired.
RefusalIsTrue == read = "refused" => origin # Anchor
===============================================================================
