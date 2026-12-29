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

    @Test
    fun `formats consistent tab titles and updates presentable name`() {
        assertEquals("Hunkweave Start", formatTabTitle("start", null))
        assertEquals("Hunkweave: Fix auth", formatTabTitle("review:abcdef1234", "Fix auth"))
        assertEquals("Hunkweave abcdef12", formatTabTitle("review:abcdef1234", null))
        assertEquals(
            "Hunkweave: A very long review title that defin…",
            formatTabTitle("review:abcdef1234", "A very long review title that definitely exceeds thirty-six chars")
        )

        val file = HunkweaveCockpitVirtualFile("/r/abcdef1234")
        assertEquals("Hunkweave abcdef12", file.presentableName)
        file.displayTitle = "Fix auth"
        assertEquals("Hunkweave: Fix auth", file.presentableName)
    }

    @Test
    fun `tab state service sanitizes deduplicates and round-trips open routes`() {
        val service = HunkweaveTabStateService()
        service.recordOpenTabs(
            listOf(" / ", "/r/rv-1", "/r/rv-1", "invalid-relative", "  /r/rv-2 "),
            "/r/rv-2"
        )
        val saved = service.state
        assertEquals(listOf("/", "/r/rv-1", "/r/rv-2"), saved.openRoutes)
        assertEquals("/r/rv-2", saved.activeRoute)

        val restored = HunkweaveTabStateService()
        restored.loadState(saved)
        assertEquals(listOf("/", "/r/rv-1", "/r/rv-2") to "/r/rv-2", restored.snapshot())

        restored.recordOpenTabs(listOf("/r/rv-1"), "/r/missing")
        assertEquals(listOf("/r/rv-1") to "/r/rv-1", restored.snapshot())
    }
}
