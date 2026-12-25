package com.genflowly.utils

import com.genflowly.models.AttachmentRef

/**
 * What a reader who did not write a message gets of it, beside the memory
 * and source redaction ([MemoryRedaction], [SourceRedaction]): nothing that
 * names the author's account. Applied on every read of a shared conversation.
 */
object SharedMessageView {

    /**
     * [refs] with their storage keys blanked. A key names the author's
     * account (`customers/<customerId>/...`), and only the author can fetch
     * the file; the id, type and name the page shows stay.
     */
    fun withoutKeys(refs: List<AttachmentRef>): List<AttachmentRef> =
        refs.map { if (it.s3Key.isEmpty()) it else it.copy(s3Key = "") }

    /**
     * A stable label for each of [authors] (message authors in conversation
     * order, repeats allowed): "participant-N" by first appearance, the same
     * for every reader, so a reader can tell the senders apart without
     * learning their customer ids.
     */
    fun aliases(authors: List<String>): Map<String, String> =
        authors.distinct().withIndex().associate { (i, author) -> author to "participant-${i + 1}" }
}
