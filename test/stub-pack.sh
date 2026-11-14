#!/bin/sh
# A stand-in for scripts/runner-package of make up and make install. The first argument is the state dir of the test.
# It writes "pack" to the file pack of the dir.
echo pack >> "$1/pack"
