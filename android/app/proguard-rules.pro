# JNI entry points are referenced by name from libnative-lib.so and must stay in the APK.
-keep class cn.openwtu.ichaoxingboard.NodeRunner { *; }

# Keep @JavascriptInterface methods exposed to WebView (StudyNative, StudyBridge).
-keepattributes JavascriptInterface
-keepclassmembers class cn.openwtu.ichaoxingboard.** {
    @android.webkit.JavascriptInterface <methods>;
}
