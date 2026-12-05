package com.genflowly.messages

/** Every message the server can show a person; codes are unique across the list. */
val ALL_SERVER_MESSAGES: List<ServerMessage> =
    AccountMessage.entries +
    AdminMessage.entries +
    AgentMessage.entries +
    AttachmentMessage.entries +
    ConnectorMessage.entries +
    ConversationMessage.entries +
    GeneralMessage.entries +
    GenerationMessage.entries +
    InstructionMessage.entries +
    KeyMessage.entries +
    MemoryMessage.entries +
    ModerationMessage.entries +
    NoteMessage.entries +
    ProjectMessage.entries +
    ReportMessage.entries +
    SearchMessage.entries +
    ToolMessage.entries +
    TurnMessage.entries +
    VoiceMessage.entries
