plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}
android {
    namespace = "pipaya.push"
    compileSdk = 37
    defaultConfig { minSdk = 24 }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_1_8; targetCompatibility = JavaVersion.VERSION_1_8 }
}
kotlin { compilerOptions { jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_1_8 } }
tasks.withType<org.gradle.api.tasks.testing.Test>().configureEach {
    // Robolectric closes real ParcelFileDescriptors through java.io.FileDescriptor.
    jvmArgs("--add-opens=java.base/java.io=ALL-UNNAMED")
}
dependencies {
    implementation(project(":tauri-android"))
    implementation("com.google.firebase:firebase-messaging:25.0.1")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.webkit:webkit:1.14.0") // same as the Tauri app
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.15.1")
}
