plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("com.google.gms.google-services")   // FCM push (google-services.json)
}

android {
    namespace = "com.nickdegs.movelog"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.nickdegs.movelog"
        minSdk = 26
        targetSdk = 36
        versionCode = (System.getenv("BUILD_NUMBER") ?: "1").toInt()
        versionName = "1.78"   // 13.12: Tam Sürüm kilidi (Play tam_surum 14,99 $, iOS paritesi). 1.77 (10.11): video yalnız telefonda, sunucuya yükleme yok, galeriye kaydet. 1.76: bahşiş. 1.75: ücretsiz + kartlar
    }

    signingConfigs {
        create("release") {
            val ks = System.getenv("MOVELOG_KEYSTORE")   // Capacitor ile aynı keystore + alias "movelog"
            if (ks != null) {
                storeFile = file(ks)
                storePassword = System.getenv("MOVELOG_KS_PASS")
                keyAlias = "movelog"
                keyPassword = System.getenv("MOVELOG_KS_PASS")
            }
        }
    }

    // 16 KB SAYFA BOYUTU (Android 15+) — CLAUDE.md zorunlu ayar tablosu. Eksikti (1.62'de eklendi):
    // native kütüphaneler (WebRTC/LiveKit, Play services) 16 KB hizalı paketlenir.
    packaging { jniLibs { useLegacyPackaging = false } }

    buildTypes {
        release {
            // R8 — CLAUDE.md zorunlu ayar ("Play optimizasyon düşük uyarısı"), kuralları HAZIR
            // (app/proguard-rules.pro: LiveKit/WebRTC JNI, googleid, FCM servisi, media3…).
            // ⚠️ 1.62'de BİLEREK KAPALI. Gerekçe: Barış 05.09'da Play'i OTO YAYIN'a aldı
            // (android-native.yml → track: production), yani main'e merge = doğrudan TÜM kullanıcılar.
            // CLAUDE.md'nin kendi uyarısı: "R8'i test etmeden açma — reflection/Compose kullanan
            // uygulamayı ÇALIŞMA ANINDA bozabilir; önce internal track'te aç-kapa test et."
            // Otomatik yayınla birlikte o test kapısı ortadan kalktığı için R8 bu sürüme BİNMİYOR:
            // 1.62 kullanıcıya giden düzeltmeleri taşır, R8 ayrı bir sürümde (1.63) iç testle açılır.
            // AÇMAK İÇİN: alttaki üç satırı yorumdan çıkar — dosya ve kurallar hazır.
            isMinifyEnabled = false
            // isMinifyEnabled = true
            // isShrinkResources = true
            // proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = if (System.getenv("MOVELOG_KEYSTORE") != null) signingConfigs.getByName("release") else null
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { compose = true }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.09.02")
    implementation(composeBom)
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-compose:1.9.2")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.6")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.6")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.navigation:navigation-compose:2.8.0")
    implementation("io.coil-kt:coil-compose:2.7.0")
    // GOOGLE İLE GİRİŞ (2026-08-08): Credential Manager + Google ID. serverClientId =
    // film-ozet web client'ı (google-services.json'daki type-3). SMS UI kaldırıldı;
    // NOT: eski SMS çağrıları /api/auth/... yanlış yoldaydı (backend /auth/...) -> zaten 404'tü.
    implementation("androidx.credentials:credentials:1.3.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.3.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
    implementation("androidx.media3:media3-exoplayer:1.4.1")
    implementation("androidx.media3:media3-ui:1.4.1")
    implementation("com.google.android.gms:play-services-location:21.3.0")   // FusedLocation (rota kaydı)
    // 16.09: osmdroid (OpenStreetMap) KALDIRILDI — canlı konum haritası uygulamadan çıkınca
    // kütüphane hiçbir yerden kullanılmaz hâle geldi, APK'yı boşuna büyütüyordu.
    // 05.11.2026: billing-ktx YALNIZ "Destek ol" bahşişi için geri geldi (hiçbir özellik açmaz). Play zorunluluğu 8.0.0+
    implementation("com.android.billingclient:billing-ktx:8.0.0")
    // (Billing.kt + PaywallScreen.kt silindi; BILLING izni bu bağımlılığın manifestinden geliyordu, o da gitti).
    implementation("com.google.android.play:integrity:1.4.0")   // Play Integrity (anti-tamper/sideload)
    // 18.09: io.livekit:livekit-android KALDIRILDI — canlı interkom/telsiz uygulamadan çıktı,
    // kütüphane hiçbir yerden kullanılmıyordu ve APK'yı boşuna büyütüyordu (osmdroid ile aynı gerekçe).
    implementation("com.google.android.gms:play-services-wearable:19.0.0")   // Wear OS saat köprüsü
    implementation(platform("com.google.firebase:firebase-bom:33.5.1"))
    implementation("com.google.firebase:firebase-messaging-ktx")   // FCM push bildirimleri
}
