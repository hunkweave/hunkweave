package dev.hunkweave.jetbrains

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class HunkweaveCockpitVirtualFileTest {
    @Test
    fun `review routes keep separate stable editor tab identities`() {
        val first = HunkweaveCockpitVirtualFile("/r/review-one")
        val firstAgain = HunkweaveCockpitVirtualFile("/r/review-one")
        val second = HunkweaveCockpitVirtualFile("/r/review-two")

        assertEquals(first, firstAgain)
        assertEquals(first.tabKey, firstAgain.tabKey)
        assertNotEquals(first, second)
        assertNotEquals(first.tabKey, second.tabKey)
    }

    @Test
    fun `non-review routes share the start tab identity`() {
        assertEquals(
            HunkweaveCockpitVirtualFile("/").tabKey,
            HunkweaveCockpitVirtualFile("/settings").tabKey
        )
    }
}
