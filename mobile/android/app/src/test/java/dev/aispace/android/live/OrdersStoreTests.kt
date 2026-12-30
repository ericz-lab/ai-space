package dev.aispace.android.live

import dev.aispace.android.core.ChatStepKind
import dev.aispace.android.core.CookieSource
import dev.aispace.android.core.DelegationView
import dev.aispace.android.core.Json
import dev.aispace.android.core.Schedule
import dev.aispace.android.core.SpaceApi
import dev.aispace.android.core.SpaceApiError
import dev.aispace.android.core.TopicState
import dev.aispace.android.core.str
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.util.concurrent.ConcurrentHashMap

/** The Orders desk's stores against a scripted Space: the list, the team, every change, the followed runs, schedules. */
@OptIn(ExperimentalCoroutinesApi::class)
class OrdersStoreTests {
    private lateinit var server: MockWebServer
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val answers = ConcurrentHashMap<String, (RecordedRequest) -> MockResponse>()
    private val paths: MutableList<String> = java.util.concurrent.CopyOnWriteArrayList()
    private val bodies: MutableList<String> = java.util.concurrent.CopyOnWriteArrayList()

    @Before fun start() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                paths.add("${request.method} ${request.path}")
                val body = request.body.clone().readUtf8()
                if (request.method != "GET") bodies.add("${request.method} ${request.path} $body")
                val path = request.path!!.substringBefore('?')
                return answers["${request.method} $path"]?.invoke(request)
                    ?: MockResponse().setResponseCode(404).setBody("""{"ok":false,"error":"not found"}""")
            }
        }
        server.start()
        answers["GET /api/orders"] = { r -> json(list(if (r.path!!.contains("archived=1")) "[]" else TOPICS)) }
    }

    @After fun stop() {
        scope.cancel()
        server.shutdown()
    }

    private val api by lazy { SpaceApi(server.url("/").toUri(), CookieSource.none) }
    private fun json(body: String, code: Int = 200) = MockResponse().setResponseCode(code).setBody(body)
    private suspend fun <T> on(block: suspend () -> T): T = withContext(scope.coroutineContext) { block() }

    private suspend fun until(what: String, ms: Long = 4000, ok: () -> Boolean) {
        try {
            withTimeout(ms) { while (!on { ok() }) delay(10) }
        } catch (e: Exception) {
            throw AssertionError("timed out waiting for $what (asked $paths)")
        }
    }

    private fun bodyOf(prefix: String): JSONObject {
        val line = bodies.lastOrNull { it.startsWith(prefix) } ?: throw AssertionError("nothing sent to $prefix (sent $bodies)")
        return JSONObject(line.substring(line.indexOf('{')))
    }

    private class Memory(var value: String? = null) : SeenStorage {
        override fun read() = value
        override fun write(value: String) { this.value = value }
    }

    @Test fun readsTheListTheArchiveAndTheTeamAndKeepsWhatWasSeen() = runBlocking {
        answers["GET /api/team"] = { json("""{"ok":false,"error":"orders are the owner's"}""", 403) }
        answers["GET /api/agents"] = { json("""{"ok":true,"agents":[{"id":"space/director","runtime":"claude"},{"id":"david/space/engineer","runtime":"codex","peer":"david"}]}""") }
        val memory = Memory()
        val s = on { OrdersStore(api, scope, memory) }
        on { s.refresh() }
        assertEquals(listOf(4L, 5L), on { s.list!!.topics.map { it.id } })
        assertEquals("claude", on { s.list!!.directorRuntime })
        on { s.loadTeam() }
        assertTrue(on { s.teamRefused })
        assertNull(on { s.team })
        assertEquals(mapOf("space/director" to "claude"), on { s.runtimes })
        val four = on { s.list!!.topics.first() }
        assertTrue(on { s.isUnread(four) })
        on { s.markSeen(four) }
        assertFalse(on { s.isUnread(four) })
        assertTrue(memory.value!!.contains("\"4\""))
        // A new store on the phone reads back what was seen.
        assertFalse(on { OrdersStore(api, scope, memory).isUnread(four) })
        on { s.showArchived(true) }
        until("the archive") { s.list?.topics?.isEmpty() == true }
        assertTrue(paths.any { it == "GET /api/orders?archived=1" })
    }

    @Test fun pollsEveryFewSecondsOnlyWhileAsked() = runBlocking {
        val s = on { OrdersStore(api, scope) }
        val job = scope.launch { s.poll(everyMs = 50) }
        until("three reads") { paths.count { it == "GET /api/orders" } >= 3 }
        job.cancel()
        delay(30)
        val after = paths.count { it == "GET /api/orders" }
        delay(200)
        assertEquals(after, paths.count { it == "GET /api/orders" })
    }

    @Test fun aNewOrderCarriesItsPillsAndAFollowUpOnlyItsTopic() = runBlocking {
        answers["POST /api/orders"] = { json("""{"ok":true,"order":{"id":9,"label":"Order #9","topic":7,"text":"x","via":"type","createdAt":"2026-12-08T00:00:00.000Z","waiting":true,"queued":false},"created":true,"url":"/","label":"Order #9"}""", 201) }
        val s = on { OrdersStore(api, scope) }
        val sent = on { s.send(OrdersStore.NewOrder("Fix the header", to = "engineer", model = "codex/basic", mode = "plan", effort = "high")) }
        assertEquals(7L, sent.topic)
        val first = bodyOf("POST /api/orders")
        assertEquals(listOf("Fix the header", "engineer", "codex/basic", "plan", "high"), listOf("text", "to", "model", "mode", "effort").map { first.str(it) })
        assertTrue(first.str("id")!!.length >= 32)
        assertFalse(first.has("when"))
        on { s.send(OrdersStore.NewOrder("to the director", to = "director")) }
        assertFalse(bodyOf("POST /api/orders").has("to"))
        on { s.send(OrdersStore.NewOrder("and the footer", topic = 4, to = "engineer", mode = "plan", queue = true)) }
        val follow = bodyOf("POST /api/orders")
        assertEquals(4L, follow.getLong("topic"))
        assertEquals("queue", follow.str("when"))
        assertFalse(follow.has("to") || follow.has("mode"))
        answers["POST /api/orders"] = { json("""{"ok":false,"error":"topic 4 is archived"}""", 409) }
        try {
            on { s.send(OrdersStore.NewOrder("again", topic = 4)) }
            fail("a refused order throws")
        } catch (e: SpaceApiError.Http) {
            assertEquals("topic 4 is archived", e.msg)
        }
    }

    @Test fun aListReadThatLeftBeforeANewOrderIsDroppedAndCannotCloseItsTopic() = runBlocking {
        val gate = java.util.concurrent.CountDownLatch(1)
        val held = java.util.concurrent.CountDownLatch(1)
        val second = java.util.concurrent.CountDownLatch(1)
        val sent = java.util.concurrent.atomic.AtomicBoolean(false)
        answers["GET /api/orders"] = { _ ->
            if (!sent.get()) {
                held.countDown()
                gate.await(5, java.util.concurrent.TimeUnit.SECONDS)
                json(list(TOPICS))
            } else {
                second.await(5, java.util.concurrent.TimeUnit.SECONDS)
                json(list("[$TOPIC_SEVEN]"))
            }
        }
        answers["POST /api/orders"] = { sent.set(true); json("""{"ok":true,"order":{"id":9,"label":"Order #9","topic":7,"text":"x","via":"type","createdAt":"2026-12-08T00:00:00.000Z","waiting":true,"queued":false}}""", 201) }
        val s = on { OrdersStore(api, scope) }
        // The poll's read leaves first and is held at the Space.
        on { s.refreshLater() }
        held.await()
        on { s.send(OrdersStore.NewOrder("new topic")) }
        // The page opens the new topic now.
        val opened = on { s.readMark() }
        gate.countDown()
        // The read the order asked for leaves only once the held one has answered: that answer was dropped.
        until("the second read") { paths.count { it == "GET /api/orders" } >= 2 }
        assertNull(on { s.list })
        second.countDown()
        until("the read after the order") { s.list?.topics?.map { it.id } == listOf(7L) }
        assertTrue(on { s.listRead } > opened)
        // Only a read that left after the topic was opened can close it.
        assertFalse(dev.aispace.android.core.OrdersRules.topicGone(on { s.list!!.topics }, 7, on { s.listRead }, opened))
        assertFalse(dev.aispace.android.core.OrdersRules.topicGone(emptyList(), 7, opened, opened))
        assertTrue(dev.aispace.android.core.OrdersRules.topicGone(emptyList(), 7, opened + 1, opened))
    }

    @Test fun anOrdersActionsAndATopicsPatchGoToTheirRoutes() = runBlocking {
        for (k in listOf("POST /api/orders/3/now", "POST /api/orders/3/resend", "POST /api/orders/3/move", "DELETE /api/orders/3", "PATCH /api/orders/topics/4", "PUT /api/orders/settings", "POST /api/delegations/7/stop")) answers[k] = { json("""{"ok":true}""") }
        answers["GET /api/orders/3"] = { json("""{"ok":true,"order":{"id":3},"topic":$TOPIC_FOUR}""") }
        val s = on { OrdersStore(api, scope) }
        on { s.orderAction(3, "now") }
        on { s.orderAction(3, "resend") }
        on { s.orderAction(3, "move", "Footer") }
        on { s.orderAction(3, "delete") }
        on { s.patchTopic(4, JSONObject().put("mode", JSONObject.NULL).put("effort", "high")) }
        on { s.saveSettings(topicDays = 5) }
        on { s.stopDelegation(7) }
        assertFalse(on { s.settingsRefused })
        answers["PUT /api/orders/settings"] = { json("""{"ok":false,"error":"orders are the owner's"}""", 403) }
        try {
            on { s.saveSettings(notify = "off") }
            fail("a refused change throws")
        } catch (e: SpaceApiError.Http) {
            assertEquals("orders are the owner's", e.msg)
            assertTrue(on { s.settingsRefused })
        }
        assertEquals("Footer", bodyOf("POST /api/orders/3/move").str("title"))
        assertTrue(bodyOf("PATCH /api/orders/topics/4").isNull("mode"))
        assertTrue(bodies.any { it == "PUT /api/orders/settings {\"topicDays\":5}" })
        assertTrue(bodies.any { it.startsWith("DELETE /api/orders/3") })
        assertEquals(4L, on { s.topicOfOrder(3) }?.id)
    }

    @Test fun anOpenTopicReadsTheLeadsTranscriptAndFollowsItsRunningTurn() = runBlocking {
        answers["GET /api/orders/topics/4"] = { json("""{"ok":true,"topic":$TOPIC_FOUR,"orders":[{"id":3,"topic":4,"text":"Fix the header","runId":"r4","waiting":false,"queued":false},{"id":5,"topic":4,"text":"later","waiting":true,"queued":true}],"delegations":[]}""") }
        answers["GET /api/agents/space/engineer/sessions/s4"] = { json("""{"ok":true,"messages":[{"role":"user","text":"〔Order #3〕\nFix the header"},{"role":"ai","text":"On it."}]}""") }
        var status = "running"
        answers["GET /api/agents/space/engineer/runs/r4"] = { json("""{"ok":true,"run":{"id":"r4","status":"$status","message":"Fix the header","startedAt":1765152000000}}""") }
        answers["GET /api/agents/space/engineer/runs/r4/events"] = {
            status = "done"
            MockResponse().setBody(
                "id: 1\ndata: {\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Looking.\"}}}\n\n" +
                    "id: 2\ndata: {\"type\":\"delegation\",\"delegation\":{\"id\":7,\"from\":{\"agent\":\"space/engineer\"},\"to\":{\"agent\":\"space/designer\",\"role\":\"designer\",\"title\":\"Designer\",\"machine\":\"\"},\"state\":\"running\",\"notes\":[]}}\n\n" +
                    "id: 3\ndata: {\"type\":\"done\"}\n\n",
            )
        }
        val topic = TopicView4()
        val c = on { TopicConversation(api, scope, 4) }
        var ended = 0
        on { c.load(topic) }
        until("the transcript and the orders") { c.messages?.size == 2 && c.detail?.orders?.size == 2 }
        on { c.followRun(topic) { ended += 1 } }
        until("the run's end") { ended == 1 }
        assertEquals(listOf(ChatStepKind.Text, ChatStepKind.Delegation), on { c.run.steps.map { it.kind } })
        assertEquals("Fix the header", on { c.run.message })
        assertEquals(1765152000000L, on { c.run.startedAt })
        assertFalse(on { c.run.live })
        // The end reads the topic again.
        until("a second read") { paths.count { it == "GET /api/orders/topics/4" } >= 2 }
        // An ended run is not followed again.
        on { c.followRun(topic) { ended += 1 } }
        delay(100)
        assertEquals(1, paths.count { it.startsWith("GET /api/agents/space/engineer/runs/r4/events") })
    }

    @Test fun aPausedRunIsPickedUpAgainAndAnswersGoToItsRoute() = runBlocking {
        answers["GET /api/agents/space/director/runs/r1"] = { json("""{"ok":true,"run":{"id":"r1","status":"running","message":"go"}}""") }
        answers["GET /api/agents/space/director/runs/r1/events"] = { MockResponse().setBody("id: 1\ndata: {\"type\":\"approval_request\",\"id\":\"q1\",\"tool\":\"Bash\",\"title\":\"ls\"}\n\n").setBodyDelay(0, java.util.concurrent.TimeUnit.MILLISECONDS).also { it.socketPolicy = okhttp3.mockwebserver.SocketPolicy.KEEP_OPEN } }
        answers["POST /api/agents/space/director/runs/r1/approvals/q1"] = { json("""{"ok":true}""") }
        answers["POST /api/agents/space/director/runs/r1/stop"] = { json("""{"ok":true}""") }
        val run = on { LiveRun(api, scope) }
        on { run.follow("/api/agents/space/director", "r1", true) }
        until("the approval") { run.steps.any { it.kind == ChatStepKind.Approval } }
        on { run.pause() }
        on { run.follow("/api/agents/space/director", "r1", true) }
        until("a second read") { paths.count { it == "GET /api/agents/space/director/runs/r1" } == 2 }
        assertNull(on { run.answer("q1", true, mapOf("a" to listOf("yes"))) })
        assertEquals("allow", bodyOf("POST /api/agents/space/director/runs/r1/approvals/q1").str("decision"))
        on { run.stop() }
        assertTrue(bodies.any { it.startsWith("POST /api/agents/space/director/runs/r1/stop") })
        on { run.pause() }
    }

    @Test fun aDelegateOnAnotherMachineIsReadThroughThePeerRoute() = runBlocking {
        answers["GET /api/peers/david/agents/space/engineer/sessions/d1"] = { json("""{"ok":false,"error":"peer offline"}""", 502) }
        val d = DelegationView(id = 7, to = DelegationView.To("space/engineer", "engineer", "Engineer", "david", "d1", null), state = "done")
        val c = on { DelegateConversation(api, scope, 7) }
        on { c.load(d) {} }
        until("the failed read") { c.unread }
        assertEquals(emptyList<Any>(), on { c.messages })
        answers["GET /api/peers/david/agents/space/engineer/sessions/d1"] = { json("""{"ok":true,"messages":[{"role":"user","text":"〔Delegation #7 · from the Director〕\nGo"}]}""") }
        on { c.load(d.copy(state = "stopped")) {} }
        until("the transcript") { c.messages?.size == 1 && !c.unread }
    }

    @Test fun schedulesAreListedCreatedProposedAndRun() = runBlocking {
        answers["GET /api/orders/schedules"] = { json("""{"ok":true,"schedules":[{"id":2,"title":"Digest","text":"sum up","schedule":{"kind":"every","everyMs":7200000},"into":"new","enabled":true,"createdAt":"x","nextAt":"2026-12-08T02:00:00.000Z"}]}""") }
        answers["POST /api/orders/schedules"] = { json("""{"ok":true,"schedule":{}}""", 201) }
        answers["POST /api/orders/schedules/2/run"] = { json("""{"ok":true,"order":{"id":11,"topic":9}}""") }
        answers["PATCH /api/orders/schedules/2"] = { json("""{"ok":true,"schedule":{}}""") }
        answers["POST /api/orders/schedules/propose"] = { r ->
            if (r.body.clone().readUtf8().contains("whenever")) json("""{"ok":false,"error":"no time in the words"}""", 422)
            else json("""{"ok":true,"proposal":{"title":"Digest","text":"sum up","schedule":{"kind":"cron","expr":"0 9 * * 1-5","tz":"Asia/Seoul"},"nextAt":"2026-12-08T00:00:00.000Z"}}""")
        }
        val s = on { SchedulesStore(api, scope) }
        on { s.refresh() }
        assertEquals(Schedule.Every(7_200_000), on { s.schedules.single().schedule })
        on { s.create(SchedulesStore.Draft("Digest", "sum up", Schedule.Cron("0 9 * * 1-5", "Asia/Seoul"))) }
        val created = bodyOf("POST /api/orders/schedules")
        assertEquals("Asia/Seoul", created.getJSONObject("schedule").str("tz"))
        assertTrue(created.isNull("to"))
        assertEquals(11L, on { s.runNow(2) })
        on { s.update(2, JSONObject().put("enabled", false)) }
        assertFalse(bodyOf("PATCH /api/orders/schedules/2").getBoolean("enabled"))
        assertEquals(Schedule.Cron("0 9 * * 1-5", "Asia/Seoul"), on { s.propose("weekdays at 9 sum up", "Asia/Seoul") }.schedule)
        assertEquals("Asia/Seoul", bodyOf("POST /api/orders/schedules/propose").str("timezone"))
        try {
            on { s.propose("whenever", "Asia/Seoul") }
            fail("words without a time are refused")
        } catch (e: SpaceApiError.Http) {
            assertEquals(422, e.code)
            assertEquals("no time in the words", e.msg)
        }
    }

    private fun TopicView4() = dev.aispace.android.core.TopicView.from(Json.requireObj(TOPIC_FOUR))!!.also { assertEquals(TopicState.Working, it.state) }

    private companion object {
        const val TOPIC_FOUR = """{"id":4,"title":"Header","sessionId":"s4","runId":"r4","state":"working","summary":"","createdAt":"2026-12-07T10:00:00.000Z","lastActiveAt":"2099-12-07T11:00:00.000Z","archived":false,"model":null,"lead":{"agent":"space/engineer","role":"engineer","title":"Engineer","permission":"edit"},"mode":null,"effort":null,"queued":1,"delegations":[]}"""
        const val TOPIC_SEVEN = """{"id":7,"title":"New","state":"working","summary":"","createdAt":"2026-12-08T00:00:00.000Z","lastActiveAt":"2026-12-08T00:00:00.000Z","archived":false,"lead":{"agent":"space/director","role":"director","title":"Director","permission":"ask"},"queued":0}"""
        const val TOPICS = """[$TOPIC_FOUR,{"id":5,"title":"Old","state":"done","summary":"Done.","createdAt":"2026-12-01T10:00:00.000Z","lastActiveAt":"2026-12-01T11:00:00.000Z","archived":false,"lead":{"agent":"space/director","role":"director","title":"Director","permission":"ask"},"queued":0}]"""

        fun list(topics: String) = """{"ok":true,"settings":{"topicDays":3,"notify":"default"},"channels":["default"],"topics":$topics,"sorting":0,"full":false,"director":{"model":null,"runtime":"claude"},"capabilities":{"claude":{"plan":true,"effort":true,"steer":true}}}"""
    }

    @Test fun aRunsFirstReadIsTriedAgainAndAnOrderKeepsItsIdOnARetry() = runBlocking {
        // The first read after the app comes back often fails: it is tried again, not taken as the run's end.
        val reads = java.util.concurrent.atomic.AtomicInteger(0)
        answers["GET /api/agents/space/director/runs/r2"] = {
            if (reads.incrementAndGet() == 1) json("""{"ok":false,"error":"starting"}""", 503)
            else json("""{"ok":true,"run":{"id":"r2","status":"running","message":"go"}}""")
        }
        answers["GET /api/agents/space/director/runs/r2/events"] = { MockResponse().setBody("id: 1\ndata: {\"type\":\"done\"}\n\n") }
        val run = on { LiveRun(api, scope, retryPause = {}) }
        var ended = 0
        on { run.follow("/api/agents/space/director", "r2", true) { ended += 1 } }
        until("the run followed to its end") { ended == 1 }
        assertNull(on { run.error })
        assertEquals(2, reads.get())
        // A refusal is not tried again.
        answers["GET /api/agents/space/director/runs/r3"] = { json("""{"ok":false,"error":"no run r3"}""", 404) }
        on { run.follow("/api/agents/space/director", "r3", true) }
        until("the refusal") { run.error != null }
        assertEquals(1, paths.count { it == "GET /api/agents/space/director/runs/r3" })
        // An order sent again with its id: the Space takes it once by that id.
        answers["POST /api/orders"] = { json("""{"ok":true,"order":{"id":9,"topic":7,"text":"x"}}""", 201) }
        val s = on { OrdersStore(api, scope) }
        val order = OrdersStore.NewOrder("again", topic = 7)
        on { s.send(order) }
        on { s.send(order.copy()) }
        val ids = bodies.filter { it.startsWith("POST /api/orders ") }.map { JSONObject(it.substring(it.indexOf('{'))).str("id") }
        assertEquals(2, ids.size)
        assertEquals(ids[0], ids[1])
    }
}
