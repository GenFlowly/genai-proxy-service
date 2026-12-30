package com.genflowly.service

import com.genflowly.config.IndexConfig

/**
 * Which of the two ways has a saved text embedded, for the whole stage: the encoding server and the engine write it into
 * the customer's collections, or the index embeds it when it hears of the save ([IndexEvents]). One of them does, so a text
 * is paid for once and never missed, and both ask here and nowhere else: a further condition for the change goes here.
 *
 * It is about new texts only. A deletion always goes to both, because what the collections hold stays findable.
 */
class EmbeddingPath(val byTheIndex: Boolean) {
    constructor(index: IndexConfig?) : this(byTheIndex = index?.takesSaves == true)
}
