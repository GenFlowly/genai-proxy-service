package com.genflowly.messages

/** Every message the server can show a person; codes are unique across the list. */
val ALL_SERVER_MESSAGES: List<ServerMessage> =
    AccountMessage.entries +
    AdminMessage.entries +
    AgentMessage.entries +
    AgentSpecMessage.entries +
    AttachmentMessage.entries +
    ConnectorMessage.entries +
    ConversationMessage.entries +
    CodingMessage.entries +
    DesktopMessage.entries +
    DeviceMessage.entries +
    GeneralMessage.entries +
    GenerationMessage.entries +
    HelperMessage.entries +
    InstructionMessage.entries +
    KeyMessage.entries +
    MemoryMessage.entries +
    ModerationMessage.entries +
    NoteMessage.entries +
    PartMessage.entries +
    PaygoMessage.entries +
    ProjectMessage.entries +
    ProviderStatsMessage.entries +
    ReportMessage.entries +
    SearchMessage.entries +
    SyncMessage.entries +
    ToolMessage.entries +
    TurnMessage.entries +
    UsageMessage.entries +
    VersionMessage.entries +
    VoiceMessage.entries
