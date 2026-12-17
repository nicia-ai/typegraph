---------------------------- MODULE SurfaceLifetime ----------------------------
(***************************************************************************)
(* Who a transaction's objects may act for, and how often TypeGraph may    *)
(* build them.                                                             *)
(*                                                                         *)
(* A transaction hands user code objects to call: collections, the command *)
(* port, the backend. Each is backed by functions TypeGraph builds and     *)
(* marks as its own. Two designs are accepted:                             *)
(*                                                                         *)
(*   "per-write"  the functions are built, and their evidence minted, for  *)
(*                every transaction; they close over that transaction.     *)
(*   "reuse"      the functions are built once per bundled base (a         *)
(*                surface) and hold no transaction; each transaction gets  *)
(*                a small view that carries its own state and passes it to *)
(*                the surface on every call.                               *)
(*                                                                         *)
(* Both must keep the same contract: a call made through an object acts in *)
(* the transaction that issued the object or is refused, an ended          *)
(* transaction's objects send nothing, a custom base's members are never   *)
(* treated as TypeGraph's own, and a copy of an object carries no trust.   *)
(* Only "reuse" bounds the work: evidence is minted once per bundled base, *)
(* however many transactions run.                                          *)
(*                                                                         *)
(* A view is named after the transaction that issued it. `bound[v]` is the *)
(* transaction whose state the object v dispatches with; it never changes  *)
(* in the contract. `slot` is a transaction a surface could remember       *)
(* between calls; the contract never reads it.                             *)
(*                                                                         *)
(* Mutant names a deliberately weakened rule. "none" is the contract; each *)
(* other value must violate a named invariant (tests/formal).              *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Txs,      \* transactions; each begins at most once
  Conns,    \* physical connections; one transaction holds a connection
  Bases,    \* backend bases a transaction can be opened over
  Bundled,  \* the bases TypeGraph built itself and nobody has mutated
  None,     \* model value: no transaction
  Design,   \* "per-write" | "reuse"
  Mutant

ASSUME Design \in {"per-write", "reuse"}
ASSUME Bundled \subseteq Bases

VARIABLES
  phase,         \* [Txs -> "new" | "open" | "ended"]
  conn,          \* [Txs -> Conns]: the connection a begun transaction uses
  holder,        \* [Conns -> Txs \cup {None}]: the transaction open on it
  base,          \* [Txs -> Bases]: the base a begun transaction runs over
  surface,       \* the bases that have a long-lived surface ("reuse")
  mints,         \* evidence mints over bundled bases so far
  bound,         \* [Txs -> Txs]: the state object v dispatches with
  slot,          \* a transaction remembered by a surface between calls
  held,          \* objects user code captured and may call at any time
  copied,        \* objects user code copied (spread, assign, Proxy)
  untrustedRan,  \* [Txs -> BOOLEAN]: the transaction knows custom code ran
  ranCustom,     \* [Txs -> BOOLEAN]: ground truth, a custom member ran in it
  foreign,       \* a call acted in a transaction other than its object's
  stray,         \* a call sent a statement outside every transaction
  trustedCopy    \* a copy was treated as TypeGraph's own object

vars == << phase, conn, holder, base, surface, mints, bound, slot, held,
           copied, untrustedRan, ranCustom, foreign, stray, trustedCopy >>

TypeOK ==
  /\ phase \in [Txs -> {"new", "open", "ended"}]
  /\ conn \in [Txs -> Conns]
  /\ holder \in [Conns -> Txs \cup {None}]
  /\ base \in [Txs -> Bases]
  /\ surface \subseteq Bases
  /\ mints \in 0..Cardinality(Txs)
  /\ bound \in [Txs -> Txs]
  /\ slot \in Txs \cup {None}
  /\ held \subseteq Txs
  /\ copied \subseteq Txs
  /\ untrustedRan \in [Txs -> BOOLEAN]
  /\ ranCustom \in [Txs -> BOOLEAN]
  /\ foreign \in BOOLEAN
  /\ stray \in BOOLEAN
  /\ trustedCopy \in BOOLEAN

Init ==
  /\ phase = [t \in Txs |-> "new"]
  /\ conn \in [Txs -> Conns]
  /\ holder = [c \in Conns |-> None]
  /\ base \in [Txs -> Bases]
  /\ surface = {}
  /\ mints = 0
  /\ bound = [t \in Txs |-> t]
  /\ slot = None
  /\ held = {}
  /\ copied = {}
  /\ untrustedRan = [t \in Txs |-> FALSE]
  /\ ranCustom = [t \in Txs |-> FALSE]
  /\ foreign = FALSE
  /\ stray = FALSE
  /\ trustedCopy = FALSE

(* A base gets a surface only when TypeGraph built it and it is unmutated. *)
SurfaceEligible(b) == b \in Bundled \/ Mutant = "surface-for-custom-base"

(* The transaction's objects are TypeGraph's own for a base that qualifies. *)
TrustedBase(b) == b \in Bundled \/ Mutant = "surface-for-custom-base"

(* A transaction begins on a free connection. Under "per-write" its        *)
(* functions are built and marked now; under "reuse" only the first        *)
(* transaction over a base builds that base's surface.                     *)
Begin(t) ==
  /\ phase[t] = "new"
  /\ holder[conn[t]] = None
  /\ phase' = [phase EXCEPT ![t] = "open"]
  /\ holder' = [holder EXCEPT ![conn[t]] = t]
  /\ slot' = t
  /\ IF Design = "reuse" /\ SurfaceEligible(base[t])
       THEN /\ surface' = surface \cup {base[t]}
            /\ mints' = IF base[t] \in surface \/ base[t] \notin Bundled
                          THEN mints ELSE mints + 1
       ELSE /\ surface' = surface
            /\ mints' = IF base[t] \in Bundled THEN mints + 1 ELSE mints
  (* A pooled view is handed to the next transaction over the same base:  *)
  (* every older object of that base now dispatches with the new state.   *)
  /\ bound' = IF Mutant = "view-rebinds"
                THEN [v \in Txs |->
                        IF base[v] = base[t] /\ phase[v] # "new" THEN t
                        ELSE bound[v]]
                ELSE bound
  /\ UNCHANGED << conn, base, held, copied, untrustedRan, ranCustom,
                  foreign, stray, trustedCopy >>

(* User code keeps a reference to an object of a transaction it is in.     *)
Capture(v) ==
  /\ phase[v] = "open"
  /\ held' = held \cup {v}
  /\ UNCHANGED << phase, conn, holder, base, surface, mints, bound, slot,
                  copied, untrustedRan, ranCustom, foreign, stray,
                  trustedCopy >>

(* User code copies an object it holds.                                    *)
Copy(v) ==
  /\ v \in held
  /\ copied' = copied \cup {v}
  /\ UNCHANGED << phase, conn, holder, base, surface, mints, bound, slot,
                  held, untrustedRan, ranCustom, foreign, stray,
                  trustedCopy >>

(* The state a call through v dispatches with. The contract passes the     *)
(* object's own state on every call; a surface that reads a remembered     *)
(* transaction acts for whichever began last. Only a call reads it, and a  *)
(* captured object means a transaction has begun, so slot is one.          *)
StateOf(v) ==
  IF Mutant = "surface-state-slot" /\ Design = "reuse"
    THEN slot
    ELSE bound[v]

(* A call through a captured object. It is admitted against its state: an  *)
(* open transaction runs it, anything else refuses it.                     *)
Call(v) ==
  /\ v \in held
  /\ LET s == StateOf(v)
         live == phase[s] = "open"
         sends == live \/ Mutant = "view-outlives-transaction"
         target == IF live THEN s ELSE holder[conn[s]]
     IN /\ foreign' = (foreign \/ (sends /\ target # None /\ target # v))
        /\ stray' = (stray \/ (sends /\ target = None))
        /\ IF sends /\ target # None /\ base[v] \notin Bundled
             THEN /\ ranCustom' = [ranCustom EXCEPT ![target] = TRUE]
                  /\ untrustedRan' =
                       [untrustedRan EXCEPT
                          ![target] = @ \/ ~TrustedBase(base[v])]
             ELSE UNCHANGED << ranCustom, untrustedRan >>
  /\ UNCHANGED << phase, conn, holder, base, surface, mints, bound, slot,
                  held, copied, trustedCopy >>

(* A call through a copy. A copy carries no private state, so it cannot    *)
(* dispatch and is not TypeGraph's own.                                    *)
CallCopy(v) ==
  /\ v \in copied
  /\ trustedCopy' = (trustedCopy \/ Mutant = "evidence-follows-copy")
  /\ UNCHANGED << phase, conn, holder, base, surface, mints, bound, slot,
                  held, copied, untrustedRan, ranCustom, foreign, stray >>

(* The transaction commits or rolls back and frees its connection.         *)
End(t) ==
  /\ phase[t] = "open"
  /\ phase' = [phase EXCEPT ![t] = "ended"]
  /\ holder' = [holder EXCEPT ![conn[t]] = None]
  /\ UNCHANGED << conn, base, surface, mints, bound, slot, held, copied,
                  untrustedRan, ranCustom, foreign, stray, trustedCopy >>

Next ==
  \/ \E t \in Txs : Begin(t) \/ End(t)
  \/ \E v \in Txs : Capture(v) \/ Copy(v) \/ Call(v) \/ CallCopy(v)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* A call acts in the transaction that issued its object, or not at all.   *)
NoForeignDispatch == ~foreign

(* An ended transaction's objects send nothing to the driver.              *)
NoStrayDispatch == ~stray

(* A transaction a custom member ran in knows it.                          *)
CustomCodeIsKnown == \A t \in Txs : ranCustom[t] => untrustedRan[t]

(* Trust comes from TypeGraph building the object, never from a copy.      *)
TrustOnlyByConstruction == ~trustedCopy

(* A surface exists only for a base TypeGraph built.                       *)
SurfaceOnlyForBundled == surface \subseteq Bundled

(* The work "reuse" exists to bound: evidence is minted once per bundled   *)
(* base. "per-write" mints per transaction and does not meet it.           *)
MintsOncePerBase == mints <= Cardinality(Bundled)
=============================================================================
