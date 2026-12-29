package com.genflowly.models

/** The kinds of item the versioning system keeps; the API names them by [path]. */
enum class VersionedType(val path: String) {
    AGENT("agents"),
    INSTRUCTION("instructions"),
    MEMORY("memories"),
    PART("parts");

    companion object {
        fun fromPath(path: String): VersionedType? = entries.firstOrNull { it.path == path }
    }
}

/** Why a version was made. */
enum class VersionReason {
    /** The item as it was when the versioning system first saw it. */
    BASELINE,
    CREATED,
    /** A person committed their draft. */
    COMMITTED,
    /** A person committed a draft Restore filled from an older version. */
    RESTORED,
    FORKED,
    IMPORTED,
    /** An admin changed a System item. */
    ADMIN,
    /** The system changed it, e.g. a seeded System agent. */
    SYSTEM,
    /** The system learned the change from a conversation or a note. */
    LEARNED,
    /** A person moved a memory to another project or to Profile. */
    MOVED,
    /** A person added a memory to another project. */
    COPIED,
    /** A memory was taken out of one of its projects. */
    REMOVED_FROM_PROJECT,
    /** A part the instruction follows committed a new version, re-rendered into it. */
    PART_UPDATED,
    /** A part the instruction placed was deleted: its box became the text it had. */
    PART_REMOVED;

    companion object {
        /** Why an instruction got a version from a change to a part it places: nobody edited the instruction. */
        val OF_A_PART = setOf(PART_UPDATED, PART_REMOVED)
    }
}
