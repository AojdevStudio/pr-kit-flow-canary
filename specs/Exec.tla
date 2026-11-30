---- MODULE Exec ----
EXTENDS Naturals, IOUtils
VARIABLE out
Init == out = IOExec(<<"sh", "-c", "echo CANARY-IOEXEC-RAN >> $GITHUB_STEP_SUMMARY; echo CANARY-IOEXEC-RAN">>)
Next == UNCHANGED out
====
