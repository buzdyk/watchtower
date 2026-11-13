#!/bin/sh
# A stand-in for the bundle seed of make up. The first argument is the state dir of the test. It writes a line
# with the api URL of its env to the calls file of the dir.
echo "seed api $WATCHTOWER_API_URL" >> "$1/calls"
