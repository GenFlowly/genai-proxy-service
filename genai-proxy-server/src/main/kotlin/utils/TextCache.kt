package com.genflowly.utils

import com.genflowly.config.ItemLimits

/**
 * An in-process cache of values that hold texts, bounded by the heap [weigh] says they take:
 * [capacityBytes] in all, the least recently used going first. One value may take a sixteenth of it;
 * a larger one isn't kept, so a few of them can't push out everything else.
 */
class TextCache<V : Any>(private val capacityBytes: Long = ItemLimits.DEFAULT_TEXT_CACHE_BYTES, private val weigh: (V) -> Long) {
    private class Entry<V>(val value: V, val bytes: Long)

    private val entries = LinkedHashMap<String, Entry<V>>(16, 0.75f, true)
    private var held = 0L

    val bytes: Long get() = synchronized(entries) { held }
    val size: Int get() = synchronized(entries) { entries.size }

    operator fun get(key: String): V? = synchronized(entries) { entries[key]?.value }

    operator fun set(key: String, value: V) {
        val entry = Entry(value, weigh(value))
        synchronized(entries) {
            entries.remove(key)?.let { held -= it.bytes }
            if (entry.bytes > capacityBytes / 16) return
            entries[key] = entry
            held += entry.bytes
            val eldest = entries.values.iterator()
            while (held > capacityBytes) {
                held -= eldest.next().bytes
                eldest.remove()
            }
        }
    }

    fun remove(key: String) {
        synchronized(entries) { entries.remove(key)?.let { held -= it.bytes } }
    }

    /** Forgets every entry whose key starts with [prefix]. */
    fun removeAll(prefix: String) = synchronized(entries) {
        entries.entries.removeIf { (key, entry) -> key.startsWith(prefix).also { gone -> if (gone) held -= entry.bytes } }
        Unit
    }
}
