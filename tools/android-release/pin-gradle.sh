#!/usr/bin/env bash
set -euo pipefail

directory=${1:?Generated Gradle wrapper directory required}
properties="$directory/gradle-wrapper.properties"
grep -Fxq 'distributionUrl=https\://services.gradle.org/distributions/gradle-8.14.3-bin.zip' "$properties" || {
  echo 'Unexpected Gradle distribution in Android release' >&2
  exit 1
}
(cd "$directory" && printf '%s  %s\n' '7d3a4ac4de1c32b59bc6a4eb8ecb8e612ccd0cf1ae1e99f66902da64df296172' gradle-wrapper.jar | sha256sum --check)
sed -i '/^distributionSha256Sum=/d; s/^networkTimeout=.*/networkTimeout=120000/' "$properties"
printf '%s\n' 'distributionSha256Sum=bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531' >> "$properties"
