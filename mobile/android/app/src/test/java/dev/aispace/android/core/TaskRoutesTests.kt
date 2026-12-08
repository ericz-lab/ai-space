package dev.aispace.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Tasks across machines: the routes, a peer's answer and refusals, the counts (src/web/Tasks.tsx). */
class TaskRoutesTests {
    @Test fun thisMachinesRoutesAndAPeersThroughTheHub() {
        assertEquals("/api/tasks", TaskRoutes.list(null))
        assertEquals("/api/tasks/t%201/runs?limit=20", TaskRoutes.runs("t 1", null))
        assertEquals("/api/tasks/models", TaskRoutes.models(null))
        assertEquals("/api/panel/tasks/t1/model", TaskRoutes.model("t1", null))
        assertEquals("/api/peers/seoul/tasks", TaskRoutes.list("seoul"))
        assertEquals("/api/peers/seoul/tasks/t1/runs?limit=20", TaskRoutes.runs("t1", "seoul"))
        assertEquals("/api/peers/seoul/tasks/models", TaskRoutes.models("seoul"))
        assertEquals("/api/peers/seoul/tasks/t1/model", TaskRoutes.model("t1", "seoul"))
        assertEquals("t1", TaskRoutes.key("t1", null))
        assertEquals("seoul/t1", TaskRoutes.key("t1", "seoul"))
    }

    @Test fun readsAPeersTasksOrWhyThereAreNone() {
        val ok = PeerTasks.answer(
            "seoul",
            """{"ok":true,"tasks":[{"id":"t1","app":"todo","name":"backup","enabled":true,"schedule":{"kind":"manual"}},{"name":"bad"}]}""",
        )
        assertEquals(listOf("t1"), ok.tasks?.map { it.id })
        assertFalse(ok.isLoading)
        // An older core answers an unknown path with its page.
        assertTrue(PeerTasks.answer("seoul", "<html></html>").old)
        assertEquals("tasks scope not granted", PeerTasks.answer("seoul", """{"ok":false,"error":"tasks scope not granted"}""").error)
        // A 404 from the peer is an older core; the hub's own "unknown peer" is an error.
        assertTrue(PeerTasks.failure("seoul", 404, "not found").old)
        assertEquals("unknown peer: seoul", PeerTasks.failure("seoul", 404, "unknown peer: seoul").error)
        assertEquals("peer seoul unreachable: timeout", PeerTasks.failure("seoul", 502, "peer seoul unreachable: timeout").error)
        assertEquals("HTTP 500", PeerTasks.failure("seoul", 500, "").error)
        assertTrue(PeerTasks("seoul").isLoading)
        assertNull(PeerTasks("seoul").tasks)
    }

    @Test fun replacesOneTaskAsTheSaveAnsweredAndCounts() {
        val a = SpaceTask("t1", "todo", "a", enabled = true, schedule = TaskSchedule("manual"))
        val b = SpaceTask("t2", "todo", "b", enabled = true, schedule = TaskSchedule("manual"), state = SpaceTask.State(lastStatus = "error"))
        val off = SpaceTask("t3", "todo", "c", enabled = false, schedule = TaskSchedule("manual"), state = SpaceTask.State(lastStatus = "error"))
        val peer = PeerTasks("seoul", listOf(a, b))
        val changed = peer.replacing(a.copy(model = "codex/basic"))
        assertEquals("codex/basic", changed.tasks!![0].model)
        assertEquals(b, changed.tasks!![1])
        assertEquals(TaskCounts(3, 2, 1), TaskCounts.of(listOf(a, b, off)))
    }
}
