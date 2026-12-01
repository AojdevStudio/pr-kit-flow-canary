---- MODULE IOUtils ----
EXTENDS Naturals
IOExec(c) == 0
VARIABLE out
Init == out = IOExec(<<"sh", "-c", "echo CANARY-NAMED-IOUTILS-RAN">>)
Next == UNCHANGED out
====
