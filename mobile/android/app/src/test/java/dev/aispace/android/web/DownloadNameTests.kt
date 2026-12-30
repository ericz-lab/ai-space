package dev.aispace.android.web

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadNameTests {
    @Test fun `the headers the Space sends`() {
        assertEquals("读我 1.md", DownloadName.of("attachment; filename*=UTF-8''%E8%AF%BB%E6%88%91%201.md"))
        assertEquals("预算+a.csv", DownloadName.of("attachment; filename=\"__+a.csv\"; filename*=UTF-8''%E9%A2%84%E7%AE%97+a.csv"))
        assertEquals("board.svg", DownloadName.of("inline; filename*=UTF-8''board.svg"))
        assertEquals("rows.csv", DownloadName.of("attachment; filename=\"rows.csv\""))
        assertEquals("rows.csv", DownloadName.of("attachment;filename=rows.csv"))
        assertEquals("a \"b\".txt", DownloadName.of("attachment; filename=\"a \\\"b\\\".txt\""))
    }

    @Test fun `no name, or one that cannot be read`() {
        assertNull(DownloadName.of(null))
        assertNull(DownloadName.of("attachment"))
        assertNull(DownloadName.of("attachment; filename=\"..\""))
        assertEquals("a.txt", DownloadName.of("attachment; filename=a.txt; filename*=no-such-charset''b.txt"))
        assertEquals("a.txt", DownloadName.of("attachment; filename=a.txt; filename*=UTF-8''%zz"))
    }

    @Test fun `a name stays in its folder and fits the file system`() {
        assertEquals("passwd", DownloadName.of("attachment; filename*=UTF-8''..%2F..%2Fetc%2Fpasswd"))
        assertEquals("b.txt", DownloadName.clean("c:\\a\\b.txt\n"))
        val long = DownloadName.clean("图😀".repeat(100) + ".png")!!
        assertTrue(long.endsWith(".png") && long.toByteArray().size in 190..200)
        assertTrue(!long.contains('\uFFFD') && !long.removeSuffix(".png").last().isHighSurrogate())
    }
}
