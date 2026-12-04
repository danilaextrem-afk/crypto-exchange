set -eu
for sample in '1,2e-3' '1e-19'; do
  if ! maestro test -e SAMPLE="$sample" tools/android-e2e/converter/clipboard-source.yaml; then
    adb exec-out screencap -p > evidence/startup-retry.png
    adb shell am force-stop com.veltrix.app
    maestro test -e SAMPLE="$sample" tools/android-e2e/converter/clipboard-source.yaml
  fi
  adb shell input keycombination 113 29
  adb shell input keycombination 113 31
  maestro test tools/android-e2e/converter/open.yaml
  python3 tools/android-e2e/converter/check.py '12,5'
  adb shell input keycombination 113 29
  adb shell input text 42
  python3 tools/android-e2e/converter/check.py 42
  adb shell input keycombination 113 29
  adb shell input keycombination 113 50
  sleep 1
  adb exec-out screencap -p > "evidence/paste-$sample.png"
  expected='42'
  if [ "$sample" = '1,2e-3' ]; then expected='0.0012'; fi
  python3 tools/android-e2e/converter/check.py "$expected"
done
