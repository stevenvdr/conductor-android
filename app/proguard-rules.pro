# kotlinx.serialization and Retrofit ship their own consumer rules.

# SlowCallInterceptor reads this annotation from the Retrofit method at run time.
-keep @interface build.conductor.android.client.data.api.SlowCall

# The QR scanner of Google Play services creates these classes by name. The rules in its
# libraries keep the classes, but since AGP 9 not their constructors, and then the scanner crashes.
-keep class * implements com.google.firebase.components.ComponentRegistrar { <init>(); }
-keep class * implements com.google.android.datatransport.runtime.backends.BackendFactory { <init>(); }
