package com.genflowly.messages

/** The Mac app talking to the server: its runner registering, taking coding jobs and reporting them; its releases. */
enum class DesktopMessage(
    override val english: String,
    override val literals: Map<String, String> = emptyMap(),
) : ServerMessage {
    DESKTOP_RUNNER_ID_INVALID("'{runnerId}' isn't a Mac app runner id."),
    DESKTOP_RUNNER_NOT_REGISTERED("This Mac app isn't registered. Restart the Mac app to register it again."),
    DESKTOP_JOB_NOT_FOUND("Coding job '{jobId}' not found."),
    DESKTOP_JOB_NOT_RUNNING("Coding job '{jobId}' isn't running: it is {status}."),
    DESKTOP_JOB_ENDED("Coding job '{jobId}' has already ended: it is {status}."),
    DESKTOP_EVENTS_GAP("Coding job '{jobId}' is missing events: send them again from event {expectedSeq}."),
    DESKTOP_EVENTS_INVALID("Every event of a coding job needs a sequence number of 1 or more."),
    DESKTOP_EVENTS_TOO_MANY("Send at most {max} events at a time."),
    DESKTOP_EVENT_TOO_LARGE("An event of a coding job can be at most {max} characters."),
    DESKTOP_FAIL_CODE_MISSING("Say why the coding job failed: the code is missing."),
    DESKTOP_QUESTION_INVALID("A coding job's question needs a request id and a prompt of at most {max} characters, with at most {maxOptions} options."),
    DESKTOP_QUESTION_WITHDRAWN("Coding job '{jobId}' no longer waits for an answer to this question."),
    DESKTOP_UNAVAILABLE("Coding jobs aren't available right now. Please try again."),
    DESKTOP_RELEASES_UNAVAILABLE("No Mac app release is available right now."),
    DESKTOP_MODEL_UNAVAILABLE("The embedding model '{model}' ({version}) isn't available for download."),
    DESKTOP_ENGINE_UNAVAILABLE("The engine {version} isn't available for download."),
    DESKTOP_UPDATE_REQUIRED("Unbiase Code {minimumVersion} or later is needed to run coding agents on this Mac. Update the app to continue."),
}
