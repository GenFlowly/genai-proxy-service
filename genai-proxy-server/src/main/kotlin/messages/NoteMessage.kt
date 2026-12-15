package com.genflowly.messages

enum class NoteMessage(override val english: String) : ServerMessage {
    NOTE_FETCH_FAILED("Failed to fetch notes"),
    NOTE_SAVE_FAILED("Failed to save note"),
    NOTE_NOT_FOUND("Note not found"),
    NOTE_DELETE_FAILED("Failed to delete note"),
}
