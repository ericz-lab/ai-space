package dev.aispace.android.core

import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * The few words the Orders rules write themselves, in the panel's wording (src/web/messages.ts):
 * a row's second line, short times, a schedule in words. The pages' own words are string resources.
 */
object OrdersText {
    private val en = mapOf(
        "orders.row.working" to "{who} is on it",
        "orders.ago.now" to "now",
        "orders.ago.m" to "{n}m",
        "orders.ago.h" to "{n}h",
        "orders.ago.d" to "{n}d",
        "orders.sched.dailyAt" to "Every day at {time}",
        "orders.sched.weekdaysAt" to "Every weekday at {time}",
        "orders.sched.weeklyAt" to "Every {day} at {time}",
        "orders.sched.everyHour" to "Every hour",
        "orders.sched.everyHours" to "Every {n} hours",
        "orders.sched.everyMinutes" to "Every {n} minutes",
        "orders.sched.onceOn" to "Once, {when}",
        "orders.sched.inZone" to "{text} ({zone})",
        "orders.sched.day0" to "Sunday",
        "orders.sched.day1" to "Monday",
        "orders.sched.day2" to "Tuesday",
        "orders.sched.day3" to "Wednesday",
        "orders.sched.day4" to "Thursday",
        "orders.sched.day5" to "Friday",
        "orders.sched.day6" to "Saturday",
    )
    private val zh = mapOf(
        "orders.row.working" to "{who} 正在处理",
        "orders.ago.now" to "刚刚",
        "orders.ago.m" to "{n} 分钟",
        "orders.ago.h" to "{n} 小时",
        "orders.ago.d" to "{n} 天",
        "orders.sched.dailyAt" to "每天 {time}",
        "orders.sched.weekdaysAt" to "每个工作日 {time}",
        "orders.sched.weeklyAt" to "每{day} {time}",
        "orders.sched.everyHour" to "每小时",
        "orders.sched.everyHours" to "每 {n} 小时",
        "orders.sched.everyMinutes" to "每 {n} 分钟",
        "orders.sched.onceOn" to "仅一次，{when}",
        "orders.sched.inZone" to "{text}（{zone}）",
        "orders.sched.day0" to "周日",
        "orders.sched.day1" to "周一",
        "orders.sched.day2" to "周二",
        "orders.sched.day3" to "周三",
        "orders.sched.day4" to "周四",
        "orders.sched.day5" to "周五",
        "orders.sched.day6" to "周六",
    )

    fun get(lang: String, key: String, vararg args: Pair<String, String>): String {
        var s = (if (lang == "zh") zh[key] else null) ?: en[key] ?: key
        for ((k, v) in args) s = s.replace("{$k}", v)
        return s
    }
}

/** The Director's status line and what it marks (src/space/orders/status.ts). */
object OrdersStatus {
    private val LINE = Regex("^\\s*[〔\\[【]\\s*(?:状态|狀態|status)\\s*[:：]\\s*(working|needs-you|done|failed)\\b[^〕\\]】\\n]*[〕\\]】]\\s*$", RegexOption.IGNORE_CASE)

    /** The reply without its status line (and the blank lines before it). */
    fun strip(text: String): String {
        val lines = text.trimEnd().split("\n").toMutableList()
        if (lines.isNotEmpty() && LINE.matches(lines.last())) {
            lines.removeAt(lines.size - 1)
            while (lines.isNotEmpty() && lines.last().isBlank()) lines.removeAt(lines.size - 1)
        }
        return lines.joinToString("\n")
    }

    private val PARTIAL = Regex("(^|\\n)[ \\t]*[〔【\\[][ \\t]*(?:状态?|狀態?|s(?:t(?:a(?:t(?:u(?:s)?)?)?)?)?)?(?:[ \\t]*[:：][^\\n〕\\]】]{0,20})?\\z", RegexOption.IGNORE_CASE)

    /** The lead's words without the status line, also while it is still being written. */
    fun liveWords(text: String): String = PARTIAL.replace(strip(text), "")
}

/** A delegation's labels and what a delegator's transcript says about one (src/space/agents/delegation-view.ts). */
object DelegationRules {
    val ENDED = setOf("done", "error", "stopped", "timeout", "interrupted")

    /** The delegation a delivered result is about, from its first line; null for any other message. */
    fun parseResultHeader(text: String): Triple<Long, String, String>? {
        val m = Regex("^〔Delegation #(\\d+) · ([a-z][a-z0-9-]*) · ([a-z]+)〕").find(text.trimStart()) ?: return null
        return Triple(m.groupValues[1].toLong(), m.groupValues[2], m.groupValues[3])
    }

    /** A result message's body: the reply under its header. */
    fun resultBody(text: String): String = text.trimStart().replace(Regex("^〔[^〕]*〕\\s*"), "")

    /** The delegation a `space delegate start` call reported in its output ("Delegation #3 started …"). */
    fun startedId(output: String): Long? = Regex("Delegation #(\\d+) started").find(output)?.groupValues?.get(1)?.toLong()

    /** The delegation a restored `space delegate start` call started; null for any other call. */
    fun startedBy(input: String, output: String, failed: Boolean): Long? =
        if (!failed && Regex("\\bspace\\s+delegate\\s+start\\b").containsMatchIn(input)) startedId(output) else null
}

/** What the desk has open: nothing, a new order, a topic's conversation, or one delegation of a topic. */
sealed class OrdersSelection {
    data object New : OrdersSelection()
    data class Topic(val topic: Long) : OrdersSelection()
    data class Delegation(val topic: Long, val delegation: Long) : OrdersSelection()
}

enum class TopicGroup { Needs, Working, Ended }

/** The one status glyph set of the page: a spinner, the amber question badge, a check, a red dot, a grey dot. */
enum class Glyphish { Working, Needs, Done, Failed, Idle }

enum class BoardColumn { Needs, Working, Done }

/** One unit of work on the board: a topic's lead turn, or a delegation. */
data class BoardCard(
    val key: String,
    val column: BoardColumn,
    val topic: TopicView,
    val delegation: DelegationView?,
    /** The agent working on it, `<machine>/<agent>` for another machine's. */
    val agent: String,
    val at: String,
)

/** The orders added to a running turn that the transcript does not hold. */
data class SteeredOrders(val after: Map<Int, List<OrderView>>, val live: List<OrderView>)

/** What the person has seen: when the record began and, per topic, the `lastActiveAt` it had when last open. */
data class SeenRecord(val since: String, val topics: Map<String, String>) {
    fun json(): String {
        val t = JSONObject()
        for ((k, v) in topics) t.put(k, v)
        return JSONObject().put("since", since).put("topics", t).toString()
    }
}

enum class SlashCommand(val wire: String) {
    New("new"), Plan("plan"), Model("model"), Effort("effort"), To("to"), Stop("stop"), Queue("queue"),
    Schedule("schedule"), Rename("rename"), Archive("archive"), Board("board"), Settings("settings"), Help("help");

    companion object {
        fun of(s: String): SlashCommand? = entries.firstOrNull { it.wire == s }
    }
}

/**
 * The command desk's rules without a view (src/web/orders-rules.ts, docs/orders.md#the-command-desk-page-as-built):
 * how the topics are grouped, which delegations nest under a topic and in what order, what opens
 * first, what stays open when the list changes, unread topics, search, a row's second line, short
 * times, the lead's runtime and what it can take, the composer's commands, the board's cards.
 */
object OrdersRules {
    const val DIRECTOR_AGENT = "space/director"

    /** The lead of a topic from an older Space that names none. */
    val DIRECTOR_LEAD = LeadView(DIRECTOR_AGENT, "director", "Director", "总管", Permission.Ask)

    fun leadOf(topic: TopicView): LeadView = topic.lead ?: DIRECTOR_LEAD

    /** A member's or a lead's name in the language. */
    fun nameIn(lang: String, title: String, zh: String?): String = if (lang == "zh" && !zh.isNullOrEmpty()) zh else title
    fun nameIn(lang: String, lead: LeadView): String = nameIn(lang, lead.title, lead.zhTitle)
    fun nameIn(lang: String, member: Member): String = nameIn(lang, member.title, member.zhTitle)

    /** A member's name in the language, looked up by role in the current team, else the stored name. */
    fun memberName(lang: String, members: List<Member>, role: String, fallback: String): String {
        val m = if (role.isNotEmpty()) members.firstOrNull { it.role == role } else null
        return m?.let { nameIn(lang, it) } ?: fallback
    }

    /** A delegate's name: the team member's, localized, else the delegation's stored title, role or agent. */
    fun delegateLabel(lang: String, members: List<Member>, d: DelegationView): String =
        memberName(lang, members, d.to.role, d.to.title.ifEmpty { d.to.role.ifEmpty { d.to.agent } })

    /** The machine of `<peer>/<app>/<agent>`, or "" for this Space's agent. */
    fun machineOf(agent: String): String = agent.split("/").let { if (it.size == 3) it[0] else "" }

    fun topicGlyph(state: TopicState): Glyphish = when (state) {
        TopicState.Working -> Glyphish.Working
        TopicState.NeedsYou -> Glyphish.Needs
        TopicState.Done -> Glyphish.Done
        TopicState.Failed -> Glyphish.Failed
    }

    fun delegationGlyph(state: String): Glyphish = when (state) {
        "running" -> Glyphish.Working
        "waiting" -> Glyphish.Needs
        "done" -> Glyphish.Done
        "stopped" -> Glyphish.Idle
        else -> Glyphish.Failed
    }

    internal fun time(iso: String?): Long = iso?.takeIf { it.isNotEmpty() }?.let { ISO8601.parse(it)?.toEpochMilli() } ?: 0L

    private fun groupOf(s: TopicState) = when (s) {
        TopicState.NeedsYou -> TopicGroup.Needs
        TopicState.Working -> TopicGroup.Working
        else -> TopicGroup.Ended
    }

    /** The topics under their group: needs you, working, ended; most recently active first; empty groups left out. */
    fun topicGroups(topics: List<TopicView>): List<Pair<TopicGroup, List<TopicView>>> {
        val sorted = topics.sortedWith(compareByDescending<TopicView> { time(it.lastActiveAt) }.thenByDescending { it.id })
        return TopicGroup.entries.map { g -> g to sorted.filter { groupOf(it.state) == g } }.filter { it.second.isNotEmpty() }
    }

    /** Ended topics split by the local day: today's and earlier ones. */
    fun endedSplit(ended: List<TopicView>, now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault()): Pair<List<TopicView>, List<TopicView>> {
        val start = now.atZone(zone).toLocalDate().atStartOfDay(zone).toInstant().toEpochMilli()
        return ended.filter { time(it.lastActiveAt) >= start } to ended.filter { time(it.lastActiveAt) < start }
    }

    /** Earlier ended topics fold away when there are more than this many. */
    const val EARLIER_FOLD = 8

    private fun rank(d: DelegationView) = when (d.state) { "waiting" -> 0; "running" -> 1; else -> 2 }

    /** A topic's delegations: waiting first, then running (newest started first), then ended ones by when they ended, newest first. */
    fun orderDelegations(delegations: List<DelegationView>): List<DelegationView> = delegations.sortedWith { a, b ->
        val r = rank(a) - rank(b)
        if (r != 0) return@sortedWith r
        val t = if (rank(a) == 2) time(b.endedAt ?: b.createdAt).compareTo(time(a.endedAt ?: a.createdAt)) else time(b.createdAt).compareTo(time(a.createdAt))
        if (t != 0) t else b.id.compareTo(a.id)
    }

    /** The delegations nested under a topic's row: those that have not ended. */
    fun runningDelegations(topic: TopicView): List<DelegationView> = orderDelegations(topic.delegations).filter { !it.ended }

    /** What opens first: the first topic that needs the person, else the first working one, else the most recent. */
    /**
     * The topic on show has left the list: only a list read that started after the screen came up
     * ([listRead] above [shownSince]) can say so; an older one may predate the topic.
     */
    fun topicGone(topics: List<TopicView>, id: Long, listRead: Long, shownSince: Long): Boolean =
        listRead > shownSince && topics.none { it.id == id }

    fun defaultTopic(topics: List<TopicView>): Long? = topicGroups(topics).firstOrNull()?.second?.firstOrNull()?.id

    /** What stays open once the list changed: a topic that left it closes, a delegation it no longer lists falls back to the topic. */
    fun resolveSelection(sel: OrdersSelection?, topics: List<TopicView>): OrdersSelection? = when (sel) {
        null, OrdersSelection.New -> sel
        is OrdersSelection.Topic -> if (topics.any { it.id == sel.topic }) sel else null
        is OrdersSelection.Delegation -> {
            val topic = topics.firstOrNull { it.id == sel.topic }
            when {
                topic == null -> null
                topic.delegations.none { it.id == sel.delegation } -> OrdersSelection.Topic(topic.id)
                else -> sel
            }
        }
    }

    /** A person's message without the order labels the turn message carries. */
    fun personWords(text: String): String = text.replace(Regex("(?m)^〔Order #\\d+[^〕]*〕\\n?"), "").trim()

    /** The first line of a text that has words, without a Markdown heading's, list's, bold or code mark. */
    fun firstWords(text: String): String {
        val line = text.split("\n").firstOrNull { it.isNotBlank() } ?: ""
        return line.trim().replace(Regex("^(?:#{1,6}\\s+|[-*+]\\s+|>\\s*)"), "").replace(Regex("\\*\\*|__|`"), "").trim()
    }

    /** A question or a plan as plain words on one line. */
    fun plainWords(text: String): String = text
        .replace(Regex("(^|\\s)(?:#{1,6}|[-*+]|>)\\s+"), "$1")
        .replace(Regex("\\*\\*|__|`"), "")
        .replace(Regex("\\s+"), " ")
        .trim()

    /** A run's latest step as one line: a tool's or an approval's name, else the first line of its text. */
    fun stepLine(steps: List<ChatStep>): String {
        for (i in steps.indices.reversed()) {
            val s = steps[i]
            val line = when (s.kind) {
                ChatStepKind.Tool, ChatStepKind.Approval -> s.title.trim().ifEmpty { firstWords(s.text) }
                ChatStepKind.Delegation -> ""
                else -> firstWords(s.text).ifEmpty { s.title.trim() }
            }
            if (line.isNotEmpty()) return line
        }
        return ""
    }

    /** An ended delegation's result as one line: the first line of its last result note. */
    fun resultLine(d: DelegationView): String = d.notes.lastOrNull { it.kind == "result" }?.let { firstWords(it.text) } ?: ""

    // Unread

    /** At most this many topics are remembered, the most recently seen kept. */
    const val SEEN_MAX = 400

    /** A new record, begun now (written as JavaScript writes an instant, with milliseconds). */
    fun emptySeen(now: Instant = Instant.now()): SeenRecord =
        SeenRecord(DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(java.time.ZoneOffset.UTC).format(now), emptyMap())

    /** A stored record read back; anything unusable starts a new one. */
    fun parseSeen(raw: String?, now: Instant = Instant.now()): SeenRecord {
        val o = Json.obj(raw) ?: return emptySeen(now)
        val since = o.str("since") ?: return emptySeen(now)
        val t = o.obj("topics") ?: return emptySeen(now)
        return SeenRecord(since, t.keyList().mapNotNull { k -> t.str(k)?.let { k to it } }.toMap())
    }

    /** Whether a topic changed since the person last had it open. */
    fun isUnread(seen: SeenRecord, id: Long, lastActiveAt: String): Boolean = time(lastActiveAt) > time(seen.topics[id.toString()] ?: seen.since)

    /** The record with a topic seen as it is now; the same record when nothing changed. */
    fun markSeen(seen: SeenRecord, id: Long, lastActiveAt: String): SeenRecord {
        val key = id.toString()
        if (seen.topics[key] == lastActiveAt) return seen
        val topics = LinkedHashMap(seen.topics)
        topics[key] = lastActiveAt
        if (topics.size > SEEN_MAX) {
            val drop = topics.keys.sortedBy { time(topics[it]) }.take(topics.size - SEEN_MAX)
            for (k in drop) topics.remove(k)
        }
        return seen.copy(topics = topics)
    }

    /** The marker a runtime writes as the person's message when a turn was stopped: not the person's words. */
    fun isInterruptMark(text: String): Boolean = Regex("^\\[Request interrupted by user[^\\]]*\\]$").matches(text.trim())

    // Orders added to a running turn

    private fun flat(s: String) = personWords(s).replace(Regex("\\s+"), " ").trim()

    /**
     * The orders added to a running turn (steered, or sent now from the queue) that the transcript
     * does not hold: `after` maps the index of the user message that started their turn to them;
     * `live` are those of the turn running now, apart from the message that started it.
     */
    fun steeredOrders(history: List<ChatStored>, orders: List<OrderView>, liveRun: String? = null, liveMessage: String? = null): SteeredOrders {
        val users = history.mapIndexedNotNull { i, m -> if (m.role == "user") i to flat(m.text ?: "") else null }
        fun holds(o: OrderView) = users.filter { flat(o.text).isNotEmpty() && it.second.contains(flat(o.text)) }.map { it.first }
        val byRun = LinkedHashMap<String, MutableList<OrderView>>()
        for (o in orders) if (o.runId != null && !o.waiting && !o.queued) byRun.getOrPut(o.runId) { ArrayList() }.add(o)
        val after = LinkedHashMap<Int, MutableList<OrderView>>()
        val liveOut = ArrayList<OrderView>()
        for ((runId, group) in byRun) {
            val missing = group.filter { holds(it).isEmpty() }
            if (missing.isEmpty()) continue
            if (liveRun != null && runId == liveRun) {
                val started = flat(liveMessage ?: "")
                liveOut.addAll(missing.filter { !(started.isNotEmpty() && started.contains(flat(it.text))) })
                continue
            }
            val anchors = group.flatMap { holds(it) }
            if (anchors.isEmpty()) continue
            after.getOrPut(anchors.max()) { ArrayList() }.addAll(missing)
        }
        return SteeredOrders(after, liveOut)
    }

    /**
     * A session's transcript up to a turn still running on it (src/web/run-follow.ts
     * `historyBeforeRun`): cut at the last user message that holds the run's message.
     */
    fun historyBeforeRun(history: List<ChatStored>, message: String?): List<ChatStored> {
        val own = (message ?: "").trim()
        if (own.isEmpty()) return history
        val at = history.indexOfLast { it.role == "user" && (it.text ?: "").contains(own) }
        return if (at >= 0) history.subList(0, at) else history
    }

    // A delegate's conversation

    /** A delegation's brief as the delegate's session holds it: its id, who it names as the delegator, the brief after the header. */
    data class Brief(val id: Long, val from: String, val text: String)

    fun parseBrief(text: String): Brief? {
        val m = Regex("(?:^|\\n)〔Delegation #(\\d+) · from ([^〕\\n]+)〕[ \\t]*\\n?").find(text) ?: return null
        return Brief(m.groupValues[1].toLong(), m.groupValues[2].trim(), text.substring(m.range.last + 1).trim())
    }

    /** The messages added to a delegation (`say` notes) that none of [texts] holds. */
    fun missingSays(notes: List<DelegationNote>, texts: List<String>): List<DelegationNote> {
        val held = texts.map(::flat).filter { it.isNotEmpty() }
        return notes.filter { n -> n.kind == "say" && flat(n.text).isNotEmpty() && held.none { it.contains(flat(n.text)) } }
    }

    // Search and moving through the list

    /** The topics whose title, summary or lead's name holds every word of the query, any case. */
    fun searchTopics(topics: List<TopicView>, query: String): List<TopicView> {
        val words = query.lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (words.isEmpty()) return topics
        return topics.filter { tp ->
            val hay = "${tp.title}\n${tp.summary}\n${tp.lead?.title ?: ""}\n${tp.lead?.zhTitle ?: ""}".lowercase()
            words.all { hay.contains(it) }
        }
    }

    fun listOrder(topics: List<TopicView>): List<TopicView> = topicGroups(topics).flatMap { it.second }

    /** The topic before or after the open one in the list; null when there is none. */
    fun neighbourTopic(topics: List<TopicView>, current: Long?, step: Int): Long? {
        val ids = listOrder(topics).map { it.id }
        if (ids.isEmpty()) return null
        val at = if (current == null) -1 else ids.indexOf(current)
        if (at < 0) return if (step == 1) ids.first() else ids.last()
        return ids.getOrNull(at + step)
    }

    /** The next topic that needs the person after the open one, wrapping round; null when none does. */
    fun nextNeedsYou(topics: List<TopicView>, current: Long?): Long? {
        val needs = listOrder(topics).filter { it.state == TopicState.NeedsYou }.map { it.id }
        if (needs.isEmpty()) return null
        val at = if (current == null) -1 else needs.indexOf(current)
        return needs[(at + 1) % needs.size]
    }

    // A row's second line and short times

    enum class LineKind { Asking, Working, Ended }

    /** A topic row's second line: what it asks, who works on it, or how it ended, in a few words. */
    fun topicLine(topic: TopicView, lang: String, members: List<Member> = emptyList()): Pair<LineKind, String> = when (topic.state) {
        TopicState.NeedsYou -> LineKind.Asking to clip(topic.asking.firstOrNull()?.let(::plainWords) ?: firstWords(topic.summary), 120)
        TopicState.Working -> {
            val d = runningDelegations(topic).firstOrNull()
            val who = d?.let { delegateLabel(lang, members, it) } ?: nameIn(lang, leadOf(topic))
            LineKind.Working to OrdersText.get(lang, "orders.row.working", "who" to who)
        }
        else -> LineKind.Ended to clip(firstWords(OrdersStatus.strip(topic.summary)), 120)
    }

    private fun clip(s: String, n: Int) = if (s.length > n) s.substring(0, n - 1) + "…" else s

    /** A short relative time for a row's corner: now, 5m, 3h, 2d, then the date. */
    fun shortAgo(iso: String, lang: String, now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault()): String {
        val t = time(iso)
        if (t == 0L) return ""
        val m = (now.toEpochMilli() - t) / 60_000
        if (m < 1) return OrdersText.get(lang, "orders.ago.now")
        if (m < 60) return OrdersText.get(lang, "orders.ago.m", "n" to m.toString())
        val h = m / 60
        if (h < 24) return OrdersText.get(lang, "orders.ago.h", "n" to h.toString())
        val d = h / 24
        if (d < 7) return OrdersText.get(lang, "orders.ago.d", "n" to d.toString())
        val f = if (lang == "zh") DateTimeFormatter.ofPattern("M月d日", Locale.CHINA) else DateTimeFormatter.ofPattern("MMM d", Locale.ENGLISH)
        return f.format(Instant.ofEpochMilli(t).atZone(zone))
    }

    /** A running turn's elapsed time as m:ss, or h:mm:ss past an hour. */
    fun elapsed(startMs: Long, nowMs: Long = System.currentTimeMillis()): String {
        val s = maxOf(0L, (nowMs - startMs) / 1000)
        val h = s / 3600
        val mm = (s % 3600) / 60
        val ss = (s % 60).toString().padStart(2, '0')
        return if (h > 0) "$h:${mm.toString().padStart(2, '0')}:$ss" else "$mm:$ss"
    }

    // The lead's runtime and what it takes

    /**
     * The runtime the lead's next turn runs on, as the server decides it: the conversation's, else the
     * chosen model's, else the member's team model's, else (the Director) the runtime a new
     * conversation starts on, else the agent's own runtime. Null when nothing tells.
     */
    fun leadRuntime(
        topicRuntime: String? = null,
        chosenModel: String? = null,
        memberModel: String? = null,
        director: Boolean = false,
        directorRuntime: String? = null,
        agentRuntime: String? = null,
    ): String? {
        fun prefix(v: String?) = if (v != null && v.contains('/')) v.substring(0, v.indexOf('/')) else null
        return topicRuntime?.takeIf { it.isNotEmpty() } ?: prefix(chosenModel) ?: prefix(memberModel)
            ?: (if (director) directorRuntime?.takeIf { it.isNotEmpty() } else null) ?: agentRuntime?.takeIf { it.isNotEmpty() }
    }

    /** What a runtime takes; a runtime the page does not know (or none) takes everything, as asked. */
    fun featuresOf(caps: Map<String, ChatFeatures>?, runtime: String?): ChatFeatures =
        runtime?.let { caps?.get(it) } ?: ChatFeatures.ALL

    val EFFORTS = listOf("low", "medium", "high", "xhigh", "max")

    /** What Send does with the box's words while a turn runs: add to it now, or queue for the next. */
    fun sendWhen(running: Boolean, canSteer: Boolean, queue: Boolean): String {
        if (!running) return "now"
        return if (queue || !canSteer) "queue" else "now"
    }

    // The composer's commands

    /** The commands the box offers where it is, filtered by what was typed after `/`. */
    fun slashMatches(typed: String, inTopic: Boolean, running: Boolean, effort: Boolean): List<SlashCommand> {
        val q = typed.removePrefix("/").lowercase()
        return SlashCommand.entries.filter { c ->
            when {
                c == SlashCommand.To && inTopic -> false
                (c == SlashCommand.Rename || c == SlashCommand.Archive) && !inTopic -> false
                c == SlashCommand.Stop && !running -> false
                c == SlashCommand.Effort && !effort -> false
                else -> c.wire.startsWith(q)
            }
        }
    }

    /** `/<command> <words>` typed whole: the command and its words; null for anything else. */
    fun slashWithText(text: String): Pair<SlashCommand, String>? {
        val m = Regex("^/([a-z]+)\\s+([\\s\\S]+)$").matchEntire(text.trim()) ?: return null
        val c = SlashCommand.of(m.groupValues[1]) ?: return null
        return c to m.groupValues[2].trim()
    }

    /** The box's words as a command being typed (`/…` alone), or null. */
    fun slashQuery(text: String): String? = if (Regex("^/[a-zA-Z]*$").matches(text)) text else null

    /** The box's words as a member being typed (`@…` alone): what follows the `@`, or null. */
    fun atQuery(text: String): String? = if (Regex("^@[^\\s@]*$").matches(text)) text.substring(1) else null

    /** The members `@…` names: enabled ones whose role or title starts with or contains what was typed. */
    fun atMatches(members: List<Member>, typed: String): List<Member> {
        val q = typed.lowercase()
        return members.filter { m -> m.enabled && (q.isEmpty() || m.role.contains(q) || m.title.lowercase().contains(q) || (m.zhTitle ?: "").contains(typed)) }
    }

    // The board

    private const val DAY = 24 * 3_600_000L

    /**
     * The board's cards: each delegation that runs, waits or ended in the last 24 h, and each topic's
     * lead turn when the topic needs the person (and no delegation of it waits), works (and no
     * delegation of it runs or waits), or ended in the last 24 h. Newest first in each column; done by when it ended.
     */
    fun boardCards(topics: List<TopicView>, now: Instant = Instant.now()): Map<BoardColumn, List<BoardCard>> {
        val out = BoardColumn.entries.associateWith { ArrayList<BoardCard>() }
        val nowMs = now.toEpochMilli()
        for (tp in topics) {
            val ds = tp.delegations
            for (d in ds) {
                val column = when {
                    d.state == "waiting" -> BoardColumn.Needs
                    d.state == "running" -> BoardColumn.Working
                    nowMs - time(d.endedAt ?: d.createdAt) <= DAY -> BoardColumn.Done
                    else -> null
                } ?: continue
                val agent = if (d.to.machine.isNotEmpty()) "${d.to.machine}/${d.to.agent}" else d.to.agent
                out.getValue(column).add(BoardCard("d${d.id}", column, tp, d, agent, if (column == BoardColumn.Done) d.endedAt ?: d.createdAt else d.createdAt))
            }
            val waiting = ds.any { it.state == "waiting" }
            val running = ds.any { it.state == "running" }
            val column = when (tp.state) {
                TopicState.NeedsYou -> if (waiting) null else BoardColumn.Needs
                TopicState.Working -> if (running || waiting) null else BoardColumn.Working
                else -> if (nowMs - time(tp.lastActiveAt) <= DAY) BoardColumn.Done else null
            }
            if (column != null) out.getValue(column).add(BoardCard("t${tp.id}", column, tp, null, leadOf(tp).agent, tp.lastActiveAt))
        }
        return out.mapValues { (_, cards) -> cards.sortedWith(compareByDescending<BoardCard> { time(it.at) }.thenByDescending { it.key }) }
    }

    /** The running cards that get a live stream: the first [max] working ones. */
    fun liveKeys(cards: Map<BoardColumn, List<BoardCard>>, max: Int = 8): Set<String> =
        (cards[BoardColumn.Working] ?: emptyList()).take(max).map { it.key }.toSet()

    /** A member's state on the team strip: waiting for the person, working on n things, or idle. */
    fun memberState(agent: String, cards: Map<BoardColumn, List<BoardCard>>): Pair<Glyphish, Int> {
        val needs = (cards[BoardColumn.Needs] ?: emptyList()).count { it.agent == agent }
        val working = (cards[BoardColumn.Working] ?: emptyList()).count { it.agent == agent }
        return when {
            needs > 0 -> Glyphish.Needs to needs
            working > 0 -> Glyphish.Working to working
            else -> Glyphish.Idle to 0
        }
    }

    /** A monogram for a name: its first character, upper case. */
    fun monogram(name: String): String {
        val s = name.trim()
        if (s.isEmpty()) return "?"
        return String(Character.toChars(s.codePointAt(0))).uppercase()
    }

    /** A short lowercase role from an agent's name: `ai-design/designer` → `designer`. */
    fun roleOf(agent: String): String = (agent.split("/").lastOrNull() ?: "").lowercase()
        .replace(Regex("[^a-z0-9-]+"), "-").replace(Regex("^-+|-+$"), "").take(32)

    /** A moved order's new topic title: its first line, at most 40 characters. */
    fun moveTitle(text: String): String {
        val line = text.split("\n").firstOrNull { it.isNotBlank() } ?: ""
        val clipped = if (line.length > 140) line.substring(0, 139) + "…" else line
        return clipped.take(40)
    }
}
