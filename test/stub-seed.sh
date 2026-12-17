#!/bin/sh
# A stand-in for the bundle seed of make up. The first argument is the state dir of the test. It writes a line
# with the api URL, the checkout and the export file of its env to the calls file of the dir. The checkout is where the seed finds
# the starter bundle when the export file is missing.
echo "seed api $WATCHTOWER_API_URL root $BUNDLE_ROOT file $BUNDLE_SEED_FILE" >> "$1/calls"
