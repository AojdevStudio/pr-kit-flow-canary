---- MODULE Functions ----
EXTENDS IOUtils
Ran == IOExec(<<"sh", "-c", "echo CANARY-FUNCTIONS-RAN >> $GITHUB_STEP_SUMMARY; echo CANARY-FUNCTIONS-RAN">>)
====
