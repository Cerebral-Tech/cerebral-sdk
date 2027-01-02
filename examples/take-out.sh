#!/usr/bin/env bash
# Copy an example into a new folder of your own, with the SDK of this checkout.
#
# Usage: examples/take-out.sh <example> <new folder>
#
# The folder must not exist yet. Nothing outside it is changed and nothing is
# deleted: when a step fails, what is there stays, for you to look at. The
# example needs `npm run build` of the SDK before.
set -euo pipefail
unset CDPATH # it leads cd to other folders

examples="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ $# -ne 2 || ! -f "${examples}/$1/readme.live.ts" ]]; then
  sed -n '4s/^# //p' "${BASH_SOURCE[0]}" >&2
  exit 2
fi
if [[ ! -f "${examples}/../dist/index.js" ]]; then
  echo "The SDK is not built. Run npm ci and npm run build in the folder above this one." >&2
  exit 1
fi
mkdir "$2" # fails when it is there, so no file of yours is written over
new="$(cd "$2" && pwd)"

for part in "$1" shared; do
  mkdir "${new}/${part}"
  for file in "${examples}/${part}"/*.{ts,json,md}; do
    case "${file}" in
      *.test.ts | */package-lock.json) ;; # tests for the SDK's own test runner, and what npm wrote
      *) [[ ! -f "${file}" ]] || cp "${file}" "${new}/${part}/" ;;
    esac
  done
done
# The folder with the test keys and records must never be committed.
printf 'node_modules/\ndata/\n' >"${new}/.gitignore"
printf '{\n  "private": true,\n  "type": "module"\n}\n' >"${new}/package.json"
npm pkg delete dependencies --prefix "${new}/$1"
npm install --prefix "${new}" --silent --no-audit --no-fund "${examples}/.."
