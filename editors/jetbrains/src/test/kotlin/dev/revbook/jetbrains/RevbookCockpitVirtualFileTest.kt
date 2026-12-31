package dev.revbook.jetbrains

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class RevbookCockpitVirtualFileTest {
    @Test
    fun `review routes keep separate stable editor tab identities`() {
        val first = RevbookCockpitVirtualFile("/r/review-one")
        val firstAgain = RevbookCockpitVirtualFile("/r/review-one")
        val second = RevbookCockpitVirtualFile("/r/review-two")

        assertEquals(first, firstAgain)
        assertEquals(first.tabKey, firstAgain.tabKey)
        assertNotEquals(first, second)
        assertNotEquals(first.tabKey, second.tabKey)
    }

    @Test
    fun `non-review routes share the start tab identity`() {
        assertEquals(
            RevbookCockpitVirtualFile("/").tabKey,
            RevbookCockpitVirtualFile("/settings").tabKey
        )
    }

    @Test
    fun `formats consistent tab titles and updates presentable name`() {
        assertEquals("RevBook Start", formatTabTitle("start", null))
        assertEquals("RevBook: Fix auth", formatTabTitle("review:abcdef1234", "Fix auth"))
        assertEquals("RevBook abcdef12", formatTabTitle("review:abcdef1234", null))
        assertEquals(
            "RevBook: A very long review title that defin…",
            formatTabTitle("review:abcdef1234", "A very long review title that definitely exceeds thirty-six chars")
        )

        val file = RevbookCockpitVirtualFile("/r/abcdef1234")
        assertEquals("RevBook abcdef12", file.presentableName)
        file.displayTitle = "Fix auth"
        assertEquals("RevBook: Fix auth", file.presentableName)
    }

    @Test
    fun `tab state service sanitizes deduplicates and round-trips open routes`() {
        val service = RevbookTabStateService()
        service.recordOpenTabs(
            listOf(" / ", "/r/rv-1", "/r/rv-1", "invalid-relative", "  /r/rv-2 "),
            "/r/rv-2"
        )
        val saved = service.state
        assertEquals(listOf("/", "/r/rv-1", "/r/rv-2"), saved.openRoutes)
        assertEquals("/r/rv-2", saved.activeRoute)

        val restored = RevbookTabStateService()
        restored.loadState(saved)
        assertEquals(listOf("/", "/r/rv-1", "/r/rv-2") to "/r/rv-2", restored.snapshot())

        restored.recordOpenTabs(listOf("/r/rv-1"), "/r/missing")
        assertEquals(listOf("/r/rv-1") to "/r/rv-1", restored.snapshot())
    }
}
