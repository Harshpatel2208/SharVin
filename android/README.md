# SharVin for Android

The Bubblewrap manifest wraps the production SharVin PWA as a Trusted Web Activity. The Android package is `app.sharvin.b2b`.

To rebuild, use Bubblewrap 1.28.1, JDK 17 and Android SDK 36. Copy `twa-manifest.json` into a scratch directory, configure the signing key path in that copy, then run `bubblewrap update --skipVersionUpgrade` and `bubblewrap build`. Increase the version code for subsequent Play uploads.

Publish the signed APK at `client/public/downloads/sharvin-android.apk`. Keep the signed AAB and upload key outside the website assets. The upload key and its password need a secure backup for future releases.

For Google Play, upload the AAB to an internal testing track. Add the **Play app signing certificate** SHA-256 fingerprint to `client/public/.well-known/assetlinks.json` alongside the direct-download certificate. After deploying that file, install the Play build and check full-screen launch, login and offline POS before promoting the release.
