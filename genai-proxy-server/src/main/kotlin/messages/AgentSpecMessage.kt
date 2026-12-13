package com.genflowly.messages

/** Agent specs (YAML or JSON): reading, checking, importing and exporting one. */
enum class AgentSpecMessage(override val english: String) : ServerMessage {
    AGENT_SPEC_FORMAT_INVALID("format is yaml or json."),
    AGENT_SPEC_NOT_JSON("The spec isn't valid JSON"),
    AGENT_SPEC_NOT_YAML("The spec isn't valid YAML"),
    AGENT_SPEC_EMPTY("The spec is empty."),
    AGENT_SPEC_ANCHORS_UNSUPPORTED("Anchors and aliases (& and *) aren't supported."),
    AGENT_SPEC_KEY_NOT_TEXT("Keys must be plain text."),
    AGENT_SPEC_MERGE_KEYS_UNSUPPORTED("Merge keys (<<) aren't supported."),
    AGENT_SPEC_KEY_TWICE("The key '{key}' appears twice."),
    AGENT_SPEC_VALUE_UNSUPPORTED("Unsupported YAML value."),
    AGENT_SPEC_NUMBER_TOO_LARGE("'{value}' is too large a number."),
    AGENT_SPEC_NUMBER_NOT_JSON("'{value}' isn't a number JSON can hold."),
    AGENT_SPEC_INSTRUCTION_NOT_IN_ACCOUNT("Instruction '{name}' isn't in your account yet. Import the file to add it."),
    AGENT_SPEC_HELPER_NOT_IN_LIBRARY(
        "Helper '{name}' isn't in your library as written. Import the file to add it, or pick it under the step's Helpers."
    ),
    AGENT_SPEC_TOO_LARGE("The spec is {size} KB; the most is {max} KB."),
    AGENT_SPEC_NOT_MAPPING("A spec is a mapping with specVersion, name, steps and routes."),
    AGENT_SPEC_KEY_UNKNOWN("Unknown key '{key}'. A spec has {keys}."),
    AGENT_SPEC_VERSION_MISSING("Say which spec version this is: specVersion: {version}."),
    AGENT_SPEC_VERSION_TOO_NEW("Spec version {version} is newer than this app reads ({supported})."),
    AGENT_SPEC_VERSION_INVALID("Spec version {version} doesn't exist; the first is 1."),
    AGENT_SPEC_NAME_MISSING("Give the agent a name."),
    AGENT_SPEC_CATEGORY_INVALID("category is one of {allowed}."),
    AGENT_SPEC_MAX_ROUNDS_NOT_INTEGER("maxRounds is a whole number."),
    AGENT_SPEC_STEPS_MISSING("An agent needs at least one step."),
    AGENT_SPEC_TOO_MANY_STEPS("The spec has {count} steps; the most is {max}."),
    AGENT_SPEC_STEP_NOT_MAPPING("Each step is a mapping with an id and a type."),
    AGENT_SPEC_STEP_ID_MISSING("Give the step an id."),
    AGENT_SPEC_STEP_ID_INVALID(
        "Step id '{stepId}' starts with a letter and uses only letters, digits, '-' and '_' (and isn't START or END)."
    ),
    AGENT_SPEC_STEP_ID_DUPLICATE("Two steps have the id '{stepId}'."),
    AGENT_SPEC_STEP_TYPE_UNKNOWN("Step '{stepId}' has type '{type}'; a step's type is one of {allowed}."),
    AGENT_SPEC_BRANCHES_MISSING("Step '{stepId}' lists its branches: branches: [{ steps: [...] }, ...]."),
    AGENT_SPEC_BRANCH_STEPS_MISSING("Each branch of step '{stepId}' lists its steps: { steps: [...] }."),
    AGENT_SPEC_FLOW_STEPS_MISSING("Step '{stepId}' lists the steps it runs: steps: [...]."),
    AGENT_SPEC_STEP_KEY_UNKNOWN("Step '{stepId}' has an unknown key '{key}'. A step has id, type, name and config."),
    AGENT_SPEC_STEP_CONFIG_NOT_MAPPING("Step '{stepId}' config is a mapping."),
    AGENT_SPEC_INSTRUCTIONS_NOT_LIST("instructions is a list."),
    AGENT_SPEC_INSTRUCTION_NOT_MAPPING("Each instruction is a mapping with id, name, version and text."),
    AGENT_SPEC_INSTRUCTION_KEY_UNKNOWN(
        "Instruction has an unknown key '{key}'. An instruction has id, name, version and text."
    ),
    AGENT_SPEC_INSTRUCTION_ID_INVALID("Give the instruction an id: letters, digits, '-' and '_'."),
    AGENT_SPEC_INSTRUCTION_ID_DUPLICATE("Two instructions have the id '{instructionId}'."),
    AGENT_SPEC_INSTRUCTION_NAME_MISSING("Instruction '{instructionId}' needs a name."),
    AGENT_SPEC_INSTRUCTION_TEXT_MISSING("Instruction '{instructionId}' needs its text."),
    AGENT_SPEC_INSTRUCTION_VERSION_INVALID("Instruction '{instructionId}' version is a whole number from 1."),
    AGENT_SPEC_HELPERS_NOT_LIST("helpers is a list."),
    AGENT_SPEC_HELPER_NOT_MAPPING("Each helper is a mapping with id, name and whenToUse."),
    AGENT_SPEC_HELPER_KEY_UNKNOWN("Helper has an unknown key '{key}'. A helper has {keys}."),
    AGENT_SPEC_HELPER_ID_INVALID("Give the helper an id: letters, digits, '-' and '_'."),
    AGENT_SPEC_HELPER_ID_BUILT_IN("'{helperId}' is a built-in helper; give this one another id."),
    AGENT_SPEC_HELPER_ID_DUPLICATE("Two helpers have the id '{helperId}'."),
    AGENT_SPEC_HELPER_INSTRUCTION_UNKNOWN(
        "Helper '{helperId}' uses instruction '{instructionId}', which isn't in the spec's instructions."
    ),
    AGENT_SPEC_STEP_HELPER_UNKNOWN(
        "Step '{stepId}' lists helper '{helperId}', which isn't a built-in ({builtIns}) or in the spec's helpers."
    ),
    AGENT_SPEC_APPROVAL_STEP_UNKNOWN("Step {stepId}'s {key} names {target}, which isn't a step of this agent."),
    AGENT_SPEC_STEP_INSTRUCTION_UNKNOWN(
        "Step '{stepId}' uses instruction '{instructionId}', which isn't in the spec's instructions."
    ),
    AGENT_SPEC_STEP_GENERATION_CONFIG_INVALID("Step '{stepId}' config isn't a valid GENERATION config"),
    AGENT_SPEC_ROUTE_TARGET_MISSING("Route from '{from}' needs a target: a step id or END."),
    AGENT_SPEC_ROUTE_VALUE_TARGET_MISSING("Route '{value}' from '{from}' needs a target: a step id or END."),
    AGENT_SPEC_ROUTE_TARGET_UNKNOWN("Route from '{from}' goes to '{target}': no step has that id."),
    AGENT_SPEC_ROUTE_VALUE_TARGET_UNKNOWN("Route '{value}' from '{from}' goes to '{target}': no step has that id."),
    AGENT_SPEC_ROUTES_MISSING("List the routes between steps: routes: [{ from: START, to: <step> }, ...]."),
    AGENT_SPEC_ROUTE_NOT_MAPPING("Each route is a mapping with from and to."),
    AGENT_SPEC_ROUTE_FROM_MISSING("A route needs from: START or a step id."),
    AGENT_SPEC_ROUTE_FROM_UNKNOWN("Route from '{from}': no step has that id."),
    AGENT_SPEC_ROUTE_KEY_UNEXPECTED("A route has from and to; '{key}' needs route: <key> to route by a value."),
    AGENT_SPEC_START_ROUTE_TWICE("Only one route leaves START."),
    AGENT_SPEC_START_ROUTE_BY_VALUE("The run starts with one step: { from: START, to: <step> }."),
    AGENT_SPEC_ROUTE_TYPE_INVALID("A route's type is one of {allowed}."),
    AGENT_SPEC_ROUTE_KEY_MISSING("Say which value the route reads: route: <key>."),
    AGENT_SPEC_ENTRY_MISSING("Say which step runs first: { from: START, to: <step> }."),
    AGENT_SPEC_TOOL_STEP_ROUTED_BY_VALUE(
        "Step '{stepId}' calls tools, so it goes on by one plain route, not a route by value."
    ),
}
