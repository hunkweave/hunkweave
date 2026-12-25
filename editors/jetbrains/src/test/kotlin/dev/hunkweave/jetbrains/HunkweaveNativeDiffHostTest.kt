package dev.hunkweave.jetbrains

import org.junit.Assert.assertEquals
import org.junit.Test
import java.awt.image.BufferedImage

class HunkweaveNativeDiffHostTest {
    @Test
    fun badgeIconHasExpectedDimensionsAndRendersWithoutError() {
        val active = WalkthroughStepBadgeIcon(1, true)
        val inactive = WalkthroughStepBadgeIcon(12, false)
        assertEquals(16, active.iconWidth)
        assertEquals(16, active.iconHeight)
        assertEquals(16, inactive.iconWidth)

        val img = BufferedImage(32, 32, BufferedImage.TYPE_INT_ARGB)
        val g = img.createGraphics()
        try {
            active.paintIcon(null, g, 0, 0)
            inactive.paintIcon(null, g, 16, 0)
        } finally {
            g.dispose()
        }
    }

    @Test
    fun normalizeWalkthroughStepsFiltersInvalidAndClampsRanges() {
        val normalized = HunkweaveNativeDiffHost.normalizeWalkthroughSteps(
            listOf(
                NativeWalkthroughStep("", 1, 1, 5, "skip blank id"),
                NativeWalkthroughStep("ws-0", 2, 0, 3, "skip zero line"),
                NativeWalkthroughStep("ws-1", 0, 10, 4, "clamp end"),
                NativeWalkthroughStep("ws-2", 2, 15, 22, "valid")
            )
        )
        assertEquals(2, normalized.size)
        assertEquals("ws-1", normalized[0].id)
        assertEquals(1, normalized[0].index)
        assertEquals(10, normalized[0].startLine)
        assertEquals(10, normalized[0].endLine)
        assertEquals("ws-2", normalized[1].id)
        assertEquals(2, normalized[1].index)
        assertEquals(15, normalized[1].startLine)
        assertEquals(22, normalized[1].endLine)
    }
}
