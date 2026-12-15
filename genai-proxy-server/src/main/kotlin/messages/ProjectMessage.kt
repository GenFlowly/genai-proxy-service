package com.genflowly.messages

enum class ProjectMessage(override val english: String) : ServerMessage {
    PROJECT_NOT_FOUND("Project not found"),
    PROJECT_NAME_BLANK("Project name must not be blank"),
    PROJECT_NAME_TOO_LONG("Project name must be at most {max} characters"),
}
