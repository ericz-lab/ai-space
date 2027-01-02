package dev.aispace.android.widget

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import dev.aispace.android.AISpaceApplication
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/** The requests of the widgets on the home screen: a broadcast is over in a moment, and its process may end with it. */
class WidgetJob : JobService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val running = HashMap<Int, Job>()

    override fun onStartJob(params: JobParameters): Boolean {
        val widgets = (application as AISpaceApplication).model.phoneWidgets
        running[params.jobId] = scope.launch {
            if (params.jobId == SEND) {
                isSending = true
                try {
                    // What is tapped meanwhile goes with this one.
                    while (widgets.hasUnsent) widgets.send()
                    widgets.send()
                } finally {
                    isSending = false
                }
            } else {
                widgets.read()
                // What a process that ended left: an action on its way, which is asked about, or one that waited too long.
                widgets.send()
            }
            jobFinished(params, false)
        }
        return true
    }

    /** The network went, or the system wants its time back: again later. An action that was sent is then asked about, not sent again. */
    override fun onStopJob(params: JobParameters): Boolean {
        running.remove(params.jobId)?.cancel()
        return true
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val READ = 4101
        private const val SEND = 4102
        private const val SEND_ENDS = 10_000L

        /** Main thread. */
        private var isSending = false

        /** Reads every Space with a widget on the home screen, once there is a network; nothing while there is none of them. */
        fun read(context: Context) {
            if ((context.applicationContext as AISpaceApplication).model.phoneWidgets.placements.isEmpty()) return
            schedule(context, job(context, READ).build())
        }

        /** Sends what was tapped. Without a network it runs all the same after a while, to say that it did not work. */
        fun send(context: Context) {
            // Scheduled again, a running job would be stopped in the middle of its request.
            if (isSending) return
            schedule(context, job(context, SEND).setOverrideDeadline(SEND_ENDS).build())
        }

        fun cancel(context: Context) {
            val jobs = context.getSystemService(JobScheduler::class.java) ?: return
            jobs.cancel(READ)
            jobs.cancel(SEND)
        }

        private fun job(context: Context, id: Int) =
            JobInfo.Builder(id, ComponentName(context, WidgetJob::class.java)).setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)

        private fun schedule(context: Context, job: JobInfo) {
            context.getSystemService(JobScheduler::class.java)?.schedule(job)
        }
    }
}
