#!/bin/sh
# A stand-in for cli.ts wait-ops-idle in the handover of the Makefile. The first argument marks the test run. It
# writes its pid to $1/wait-started, then waits until $1/ops-idle exists, as the wait for the end of an ops run.
echo $$ >> "$1/wait-started"
while [ ! -e "$1/ops-idle" ]; do sleep 0.1; done
