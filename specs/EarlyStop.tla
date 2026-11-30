---- MODULE EarlyStop ----
(* Two clients read a counter, then write read + 1.                       *)
(* With UseVersion, a write whose read is stale rereads first.            *)
(* NoLostUpdate says every finished write counts.                         *)
EXTENDS Naturals, FiniteSets, TLC
CONSTANTS Clients, UseVersion
VARIABLES value, read, pc
vars == <<value, read, pc>>

Init == /\ value = 0
        /\ read = [c \in Clients |-> 0]
        /\ pc = [c \in Clients |-> "read"]

Read(c) == /\ TLCSet("exit", TRUE)
           /\ pc[c] = "read"
           /\ read' = [read EXCEPT ![c] = value]
           /\ pc' = [pc EXCEPT ![c] = "write"]
           /\ UNCHANGED value

Stale(c) == UseVersion /\ value # read[c]

Write(c) == /\ pc[c] = "write"
            /\ IF Stale(c)
                 THEN /\ read' = [read EXCEPT ![c] = value]
                      /\ UNCHANGED <<value, pc>>
                 ELSE /\ value' = read[c] + 1
                      /\ pc' = [pc EXCEPT ![c] = "done"]
                      /\ UNCHANGED read

Done == /\ \A c \in Clients : pc[c] = "done"
        /\ UNCHANGED vars

Next == (\E c \in Clients : Read(c) \/ Write(c)) \/ Done
Spec == Init /\ [][Next]_vars

NoLostUpdate == (\A c \in Clients : pc[c] = "done") => value = Cardinality(Clients)
====
