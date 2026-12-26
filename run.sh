#!/usr/bin/env bash
set -euo pipefail
root=$PWD
out=$root/proof
sdk=$ANDROID_HOME
export JAVA_HOME="$JAVA_HOME_21_X64"
export PATH="$JAVA_HOME/bin:$sdk/cmdline-tools/latest/bin:$sdk/emulator:$sdk/platform-tools:$sdk/build-tools/37.0.0:$PATH"
export CI=true
image='system-images;android-36;google_apis;x86_64'
mkdir -p "$HOME/.android/avd"
test -c /dev/kvm
if ! test -w /dev/kvm; then
  sudo setfacl -m "u:$(id -un):rw" /dev/kvm
fi
test -w /dev/kvm
npm install -g pnpm@12.15.0 --ignore-scripts
sdkmanager --install 'platforms;android-37.0' 'build-tools;37.0.0' emulator "$image" > "$RUNNER_TEMP/sdk.log" || { tail -20 "$RUNNER_TEMP/sdk.log"; exit 1; }
android=$sdk/platforms/android-37.0/android.jar
if ! test -r "$android"; then android=$sdk/platforms/android-37/android.jar; fi
test -r "$android"
command -v adb
emulator -accel-check
printf 'no\n' | avdmanager create avd -n reports -k "$image" -d pixel_6
(
  cd harness
  mkdir -p classes
  javac --release 11 -classpath "$android" -d classes Documents.java Send.java
  d8 --lib "$android" --min-api 29 --output . classes/test/example/documents/*.class
  aapt2 link -I "$android" --manifest AndroidManifest.xml -o unsigned.apk
  zip -q unsigned.apk classes.dex
  zipalign -f 4 unsigned.apk aligned.apk
  sender_store="$RUNNER_TEMP/sender.p12"
  pass=$(openssl rand -hex 18)
  export pass
  keytool -genkeypair -storetype PKCS12 -alias fixture -keystore "$sender_store" -storepass:env pass -keypass:env pass -keyalg RSA -keysize 2048 -dname 'CN=Test Documents' -validity 2
  apksigner sign --ks "$sender_store" --ks-pass env:pass --out sender.apk aligned.apk
)
build() (
  label=$1
  sha=$2
  cd product
  git checkout --detach "$sha"
  test "$(git rev-parse HEAD)" = "$sha"
  git diff --exit-code --quiet
  git log -1 --format="$label %H %T" | tee -a "$out/bindings.txt"
  pnpm install --frozen-lockfile --prefer-offline --optional --filter '@openclaw/mermaid-renderer...' --filter '@openclaw/gateway-protocol...' --config.ignore-scripts=false --config.engine-strict=false --config.enable-pre-post-scripts=true --config.side-effects-cache=true > "$RUNNER_TEMP/pnpm-$label.log" 2>&1 || { tail -25 "$RUNNER_TEMP/pnpm-$label.log"; exit 1; }
  node scripts/run-android-gradle.mts --proof :app:assemblePlayDebug --max-workers=2 --console=plain "-Dorg.gradle.java.home=$JAVA_HOME" > "$RUNNER_TEMP/build-$label.log" 2>&1 || { tail -50 "$RUNNER_TEMP/build-$label.log"; exit 1; }
  git diff --exit-code --quiet -- apps/android/app/src/main
  cp apps/android/app/build/outputs/apk/play/debug/*-play-debug.apk "$root/$label.apk"
  sha256sum "$root/$label.apk" | awk '{print $1}' | tee -a "$out/bindings.txt"
)
build after "$HEAD_COMMIT"
emulator -avd reports -port 5556 -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader -memory 2560 -cores 2 -camera-back none -camera-front none > "$RUNNER_TEMP/emulator.log" 2>&1 &
trap 'adb -s emulator-5556 emu kill >/dev/null 2>&1 || true' EXIT
timeout 180 adb wait-for-device || { tail -30 "$RUNNER_TEMP/emulator.log"; exit 1; }
for _ in $(seq 1 100); do
  if [[ $(adb shell getprop sys.boot_completed | tr -d '\r') == 1 ]]; then break; fi
  sleep 2
done
test "$(adb shell getprop sys.boot_completed | tr -d '\r')" = 1
adb shell wm dismiss-keyguard
adb shell wm density 360
for key in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global "$key" 0; done
adb shell settings put secure show_ime_with_hard_keyboard 0
adb shell getprop ro.build.fingerprint | tee -a "$out/bindings.txt"
adb shell getenforce | tee -a "$out/bindings.txt"
adb install --no-streaming harness/sender.apk
adb shell am start -W -n test.example.documents/.Send --es mode seed
sleep 2
adb shell content query --uri content://media/external/file --projection _display_name:mime_type | grep -E 'Agenda.pdf|Budget.csv|Sample.json' | tee -a "$out/bindings.txt"
verify() {
  local phase=$1
  adb install --no-streaming -r "$phase.apk" | grep -F Success
  local base
  base=$(adb shell pm path ai.openclaw.app.debug | tr -d '\r' | sed -n 's/^package:\(.*base.apk\)$/\1/p')
  test -n "$base"
  test "$(adb shell sha256sum "$base" | cut -d' ' -f1)" = "$(sha256sum "$phase.apk" | cut -d' ' -f1)"
  echo "$phase installed SHA-256 verified" | tee -a "$out/bindings.txt"
  adb shell pm list packages -U | grep -E 'ai.openclaw.app.debug|test.example.documents' | tee -a "$out/bindings.txt"
  if ! python3 -u harness/exercise.py "$phase" "$out" 2>&1 | tee "$out/$phase.txt"; then failure=1; fi
}
failure=0
verify after
adb shell am force-stop ai.openclaw.app.debug
build before "$MAIN_COMMIT"
verify before
exit "$failure"
