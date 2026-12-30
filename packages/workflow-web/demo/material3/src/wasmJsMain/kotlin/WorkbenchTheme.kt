import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.Font
import z9t_material3_demo.generated.resources.Res
import z9t_material3_demo.generated.resources.noto_regular
import z9t_material3_demo.generated.resources.noto_semibold

private val LightColors = lightColorScheme(
    primary = Color(0xFF1F6652), onPrimary = Color.White,
    primaryContainer = Color(0xFFBCEBD8), onPrimaryContainer = Color(0xFF0D3D30),
    secondary = Color(0xFF4B6359), onSecondary = Color.White,
    secondaryContainer = Color(0xFFD1E9DC), onSecondaryContainer = Color(0xFF243C32),
    tertiary = Color(0xFF655786), onTertiary = Color.White,
    tertiaryContainer = Color(0xFFEBDDFF), onTertiaryContainer = Color(0xFF4C3F6D),
    background = Color(0xFFF7FAF7), onBackground = Color(0xFF18211D),
    surface = Color(0xFFF7FAF7), onSurface = Color(0xFF18211D),
    surfaceVariant = Color(0xFFDBE6DF), onSurfaceVariant = Color(0xFF414B45),
    surfaceDim = Color(0xFFD7DFD9), surfaceBright = Color(0xFFF7FAF7),
    surfaceContainerLowest = Color.White, surfaceContainerLow = Color(0xFFEFF4F0),
    surfaceContainer = Color(0xFFE9EFEB), surfaceContainerHigh = Color(0xFFE3EAE5),
    surfaceContainerHighest = Color(0xFFDDE5DF),
    outline = Color(0xFF707B73), outlineVariant = Color(0xFFBFCBC3),
    inverseSurface = Color(0xFF2D3731), inverseOnSurface = Color(0xFFEDF5EE),
    inversePrimary = Color(0xFFA1D5C1), surfaceTint = Color(0xFF1F6652),
)

private val DarkColors = darkColorScheme(
    primary = Color(0xFFA1D5C1), onPrimary = Color(0xFF06382B),
    primaryContainer = Color(0xFF194D3E), onPrimaryContainer = Color(0xFFBCEBD8),
    secondary = Color(0xFFB5CDC0), onSecondary = Color(0xFF21352C),
    secondaryContainer = Color(0xFF354B42), onSecondaryContainer = Color(0xFFD1E9DC),
    tertiary = Color(0xFFCFC0EA), onTertiary = Color(0xFF35284F),
    tertiaryContainer = Color(0xFF4C3F6D), onTertiaryContainer = Color(0xFFEBDDFF),
    background = Color(0xFF101814), onBackground = Color(0xFFDEE8E0),
    surface = Color(0xFF101814), onSurface = Color(0xFFDEE8E0),
    surfaceVariant = Color(0xFF414B45), onSurfaceVariant = Color(0xFFBFCBC3),
    surfaceDim = Color(0xFF101814), surfaceBright = Color(0xFF35413A),
    surfaceContainerLowest = Color(0xFF0A120E), surfaceContainerLow = Color(0xFF181F1B),
    surfaceContainer = Color(0xFF1C241F), surfaceContainerHigh = Color(0xFF26312A),
    surfaceContainerHighest = Color(0xFF303C34),
    outline = Color(0xFF89958D), outlineVariant = Color(0xFF414B45),
    inverseSurface = Color(0xFFDEE8E0), inverseOnSurface = Color(0xFF2D3731),
    inversePrimary = Color(0xFF1F6652), surfaceTint = Color(0xFFA1D5C1),
)

private val WorkbenchShapes = Shapes(
    extraSmall = RoundedCornerShape(4.dp),
    small = RoundedCornerShape(8.dp),
    medium = RoundedCornerShape(12.dp),
    large = RoundedCornerShape(16.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

@Composable
fun WorkbenchTheme(dark: Boolean, content: @Composable () -> Unit) {
    val family = FontFamily(
        Font(Res.font.noto_regular, FontWeight.Normal),
        Font(Res.font.noto_semibold, FontWeight.Medium),
        Font(Res.font.noto_semibold, FontWeight.SemiBold),
    )
    val defaults = Typography()
    MaterialTheme(
        colorScheme = if (dark) DarkColors else LightColors,
        typography = Typography(
            displayLarge = defaults.displayLarge.copy(fontFamily = family),
            displayMedium = defaults.displayMedium.copy(fontFamily = family),
            displaySmall = defaults.displaySmall.copy(fontFamily = family),
            headlineLarge = defaults.headlineLarge.copy(fontFamily = family, fontWeight = FontWeight.SemiBold),
            headlineMedium = defaults.headlineMedium.copy(fontFamily = family, fontWeight = FontWeight.SemiBold),
            headlineSmall = defaults.headlineSmall.copy(fontFamily = family, fontWeight = FontWeight.SemiBold),
            titleLarge = defaults.titleLarge.copy(fontFamily = family, fontWeight = FontWeight.Medium),
            titleMedium = defaults.titleMedium.copy(fontFamily = family),
            titleSmall = defaults.titleSmall.copy(fontFamily = family),
            bodyLarge = defaults.bodyLarge.copy(fontFamily = family),
            bodyMedium = defaults.bodyMedium.copy(fontFamily = family),
            bodySmall = defaults.bodySmall.copy(fontFamily = family),
            labelLarge = defaults.labelLarge.copy(fontFamily = family),
            labelMedium = defaults.labelMedium.copy(fontFamily = family),
            labelSmall = defaults.labelSmall.copy(fontFamily = family),
        ),
        shapes = WorkbenchShapes,
        content = content,
    )
}
