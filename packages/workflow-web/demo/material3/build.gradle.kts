import org.jetbrains.kotlin.gradle.ExperimentalWasmDsl

plugins {
    kotlin("multiplatform") version "2.2.21"
    id("org.jetbrains.kotlin.plugin.compose") version "2.2.21"
    id("org.jetbrains.compose") version "1.9.3"
}

compose.resources {
    packageOfResClass = "z9t_material3_demo.generated.resources"
}

kotlin {
    @OptIn(ExperimentalWasmDsl::class)
    wasmJs {
        browser {
            commonWebpackConfig { outputFileName = "z9t-material3.js" }
        }
        binaries.executable()
    }

    sourceSets.commonMain.dependencies {
        implementation(compose.components.resources)
    }

    sourceSets.wasmJsMain.dependencies {
        implementation(compose.foundation)
        implementation(compose.material3)
    }
}
