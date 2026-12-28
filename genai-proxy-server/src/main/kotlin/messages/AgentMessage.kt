package com.genflowly.messages

/** Agents (graphs and their nodes), the graph editor's node presets and default-action mappings. */
enum class AgentMessage(override val english: String) : ServerMessage {
    AGENT_SYSTEM_READ_ONLY("Agent '{graphId}' is a shared System agent and is read-only — fork it to edit."),
    AGENTS_TOO_LARGE("You have too many agents to list together. Delete ones you no longer use."),
    AGENT_EXPORT_TOO_LARGE("The instructions this agent uses are too large to export together."),
    AGENT_NAME_BLANK("name must not be blank"),
    AGENT_THINKING_LEVEL_INVALID("thinkingLevel must be one of none|low|medium|high"),
    AGENT_INSTRUCTION_NOT_FOUND("instruction {instructionId} not found"),
    AGENT_INSTRUCTION_VERSION_NOT_FOUND("instruction {instructionId} v{version} not found"),
    AGENT_SYSTEM_DEFAULT_ALREADY_PUBLISHED("A System default graph is already published — update it instead."),
    AGENT_NODES_EMPTY("A graph needs at least one node."),
    AGENT_SYSTEM_DEFAULT_NOT_PUBLISHED("No System default graph is published yet."),
    AGENT_GRAPH_NOT_FOUND("Agent (graph) '{graphId}' not found."),
    AGENT_TEST_RUN_NOT_FOUND("That test run isn't kept anymore."),
    AGENT_GRAPH_ID_NOT_FOUND("graph {graphId} not found"),
    AGENT_REMOVE_NODE_NOT_IN_GRAPH("removeNodeIds: node '{nodeId}' is not part of graph '{graphId}'."),
    AGENT_ADD_NODE_TEMP_ID_TAKEN("addNodes: tempId '{tempId}' collides with an existing nodeId."),
    AGENT_NODE_REMOVED_AND_PATCHED("Node '{nodeId}' is being removed and patched in the same request."),
    AGENT_NODE_NOT_IN_GRAPH("Node '{nodeId}' is not part of graph '{graphId}'."),
    AGENT_TEMP_ID_INVALID("tempId '{tempId}' is invalid — use only letters, digits, '-' and '_'."),
    AGENT_TEMP_ID_RESERVED("tempId must not be '__end__'."),
    AGENT_TEMP_ID_DUPLICATE("Duplicate tempId '{tempId}'."),
    AGENT_NODE_TYPE_MISSING("Node '{tempId}' is missing nodeType."),
    AGENT_NODE_NAME_MISSING("Node '{tempId}' is missing a name."),
    AGENT_NODE_GENERATION_CONFIG_INVALID("Node '{nodeId}' config is not a valid GENERATION config"),
    AGENT_NODE_INSTRUCTION_NOT_FOUND("Node '{nodeId}': instruction {instructionId} not found."),
    AGENT_NODE_INSTRUCTION_VERSION_NOT_FOUND("Node '{nodeId}': instruction {instructionId} v{version} not found."),
    AGENT_RENAME_BLANK("Agent name must not be blank."),
    AGENT_MAX_ITERATIONS_OUT_OF_RANGE("maxIterations must be between 1 and 100 (got {maxIterations})."),
    AGENT_ONLY_GRAPH_MUST_STAY_DEFAULT("Cannot set isDefault to false — this is the customer's only graph. At least one graph must remain the default."),
    AGENT_NODE_CONFIG_INVALID_JSON("Node '{nodeId}' has an invalid config (not valid JSON)"),
    AGENT_ENTRY_POINT_UNKNOWN("entryPoint '{entryPoint}' is not in the graph's nodeIds."),
    AGENT_EDGE_FROM_MISSING("Edge is missing 'from' field."),
    AGENT_EDGE_TO_MISSING("Edge is missing 'to' field."),
    AGENT_EDGE_SOURCE_UNKNOWN("Edge 'from' references unknown nodeId '{from}'."),
    AGENT_EDGE_TARGET_UNKNOWN("Edge 'to' references unknown nodeId '{to}' (use '__end__' to terminate)."),
    AGENT_CONDITIONAL_EDGE_FROM_MISSING("Conditional edge is missing 'from' field."),
    AGENT_CONDITIONAL_EDGE_SOURCE_UNKNOWN("Conditional edge 'from' references unknown nodeId '{from}'."),
    AGENT_CONDITIONAL_EDGE_KEY_MISSING("Conditional edge is missing 'condition_key'."),
    AGENT_CONDITIONAL_EDGE_KEY_BLANK("Conditional edge from '{from}' has a blank condition_key."),
    AGENT_CONDITIONAL_EDGE_ROUTES_MISSING("Conditional edge from '{from}' is missing 'routes' map."),
    AGENT_CONDITIONAL_EDGE_ROUTES_NOT_BOOLEAN("Conditional edge from '{from}' ({conditionType}) must have exactly 'true' and 'false' routes."),
    AGENT_CONDITIONAL_EDGE_ROUTES_EMPTY("Conditional edge from '{from}' needs at least one route."),
    AGENT_CONDITIONAL_EDGE_TARGET_UNKNOWN("Conditional edge route target '{target}' is unknown (use a nodeId or '__end__')."),
    AGENT_CONDITIONAL_EDGE_TYPE_INVALID("Step “{name}” has an unknown route type “{conditionType}”; use one of {allowed}."),
    AGENT_RULES_EDGE_NOT_FROM_ROUTE("Step “{name}” routes by rules, which only a Route step can do."),
    AGENT_GRAPH_HAS_CYCLE("This graph contains a cycle. Loops are only supported through a TOOL_EXECUTOR node's tool_route edges, which terminate when the model stops calling tools."),
    AGENT_NODES_UNREACHABLE("The following nodes are unreachable from entryPoint '{entryPoint}': {nodeIds}. Connect them to the graph or remove them via the graph-node API."),
    AGENT_EDGES_INVALID_JSON("edges is not valid JSON"),
    AGENT_GRAPH_NODE_GONE("Graph node {nodeId} not found"),
    AGENT_GRAPH_GONE("Graph {graphId} not found"),
    AGENT_GRAPH_ENTRY_POINT_MISSING("graph {graphId} has no entry point"),
    AGENT_ENTRY_NODE_NOT_FOUND("entry node {entryPoint} not found"),
    AGENT_ENTRY_NODE_CONFIG_INVALID("entry node config is not valid GENERATION config JSON"),
    AGENT_MODEL_PREFERENCE_VENDOR_UNKNOWN("unknown model_preference vendor '{vendor}'"),
    AGENT_GRAPH_NOT_OWNED("graph {graphId} is not owned by your account"),
    AGENT_NODE_PRESET_NOT_FOUND("Node preset '{presetId}' not found."),
    AGENT_NODE_PRESET_NAME_BLANK("Preset name must not be blank."),
    AGENT_NODE_PRESET_NODE_TYPE_BLANK("Preset nodeType must not be blank."),
    AGENT_NODE_PRESET_CONFIG_INVALID_JSON("Preset config is not valid JSON"),
    AGENT_NODE_PRESET_INSTRUCTION_NOT_FOUND("Instruction {instructionId} not found."),
    AGENT_NODE_PRESET_INSTRUCTION_VERSION_NOT_FOUND("Instruction {instructionId} v{version} not found."),
    AGENT_INVALID("Invalid agent"),
    AGENT_REQUEST_TYPE_UNKNOWN("Unknown requestType '{requestType}' — one of [{validTypes}]"),
    AGENT_MAPPING_INVALID("Invalid mapping"),
    AGENT_NOT_FOUND("Agent not found"),
    AGENT_NODE_PRESET_MISSING("Node preset not found"),
    AGENT_CATEGORY_INVALID("category must be one of {allowed}"),
    AGENT_CATEGORY_CODE_NEEDS_CODING_STEP("Only an agent with a Coding agent step can be in the Code category."),
    AGENT_CATEGORY_CODE_NOT_MAPPABLE("A Code agent can't do this job. Pick an agent without a Coding agent step."),
    AGENT_NODE_TYPE_RETIRED("Node '{nodeId}' has node type '{nodeType}', which is no longer offered; it runs as an LLM Loop."),
    AGENT_STEP_JUDGES_OWN_VENDOR(
        "Step '{stepId}' judges answers from {vendors} on {vendor}, one of them. " +
            "A vendor none of the answers used judges more fairly."
    ),
    AGENT_STEP_TOOL_UNKNOWN("Step '{stepId}' lists tool '{tool}', which doesn't exist."),
    AGENT_OUTPUT_FIELDS_EMPTY("Node '{nodeId}': {path} must be a non-empty list of fields."),
    AGENT_OUTPUT_FIELD_NOT_OBJECT("Node '{nodeId}': {path} must be a field object."),
    AGENT_OUTPUT_FIELD_KEY_INVALID("Node '{nodeId}': {path} needs a key of letters, digits and '_' (not starting with a digit)."),
    AGENT_OUTPUT_FIELD_KEY_DUPLICATE("Node '{nodeId}': {path} has the key '{key}' twice."),
    AGENT_OUTPUT_FIELD_LABEL_MISSING("Node '{nodeId}': {path} needs a label."),
    AGENT_OUTPUT_FIELD_TYPE_INVALID("Node '{nodeId}': {path} has type '{type}'; use one of {allowed}."),
    AGENT_OUTPUT_FIELD_CHOICES_MISSING("Node '{nodeId}': {path} is a choice and needs a list of choices."),
    AGENT_NODE_TEMPERATURE_INVALID("Node '{nodeId}': temperature must be a number from 0 to 2 (got {value})."),
    AGENT_INNER_STEP_UNKNOWN("Node '{nodeId}' names unknown step '{stepId}'."),
    AGENT_BRANCH_STEP_UNKNOWN("Node '{nodeId}' branch {branch} names unknown step '{stepId}'."),
    AGENT_INNER_STEP_NOT_ALLOWED("Node '{nodeId}' can't hold '{stepId}'."),
    AGENT_BRANCH_STEP_NOT_ALLOWED("Node '{nodeId}' branch {branch} can't hold '{stepId}'."),
    AGENT_STEP_IN_TWO_BRANCHES("Step '{stepId}' is in more than one Parallel branch."),
    AGENT_STEP_IN_TWO_FLOWS("Step '{stepId}' is inside both '{first}' and '{second}'."),
    AGENT_INNER_STEP_TYPE_INVALID("Node '{nodeId}' holds LLM and Memory steps only ('{stepId}' is {nodeType})."),
    AGENT_BRANCH_STEP_TYPE_INVALID("Node '{nodeId}' branch {branch} holds LLM and Memory steps only ('{stepId}' is {nodeType})."),
    AGENT_FOR_EACH_STEP_HAS_EDGES(
        "Node '{nodeId}': '{stepId}' has edges of its own; the For each step sets a branch's order."
    ),
    AGENT_LOOP_STEP_HAS_EDGES(
        "Node '{nodeId}': '{stepId}' has edges of its own; the Loop step sets the order of its steps."
    ),
    AGENT_BRANCH_STEP_HAS_EDGES(
        "Node '{nodeId}' branch {branch}: '{stepId}' has edges of its own; the Parallel step sets a branch's order."
    ),
    AGENT_INNER_STEP_WRITES_ANSWER(
        "Node '{nodeId}': '{stepId}' writes the answer; steps inside a branch write their own keys."
    ),
    AGENT_BRANCH_STEP_WRITES_ANSWER(
        "Node '{nodeId}' branch {branch}: '{stepId}' writes the answer; steps inside a branch write their own keys."
    ),
    AGENT_BRANCH_STEP_CALLS_TOOLS(
        "Node '{nodeId}' branch {branch}: '{stepId}' calls tools; steps inside a branch can't call tools yet."
    ),
    AGENT_INNER_STEP_USES_HELPERS(
        "Node '{nodeId}': '{stepId}' uses helpers; steps inside a For each or Loop step can't yet."
    ),
    AGENT_INNER_STEP_ASKS_PERSON(
        "Node '{nodeId}': '{stepId}' asks the person; only steps outside a For each, Parallel or Loop step can."
    ),
    AGENT_FLOW_SETTING_OUT_OF_RANGE("Node '{nodeId}': {setting} must be a whole number from {min} to {max}."),
    AGENT_STEP_SETTING_NUMBER_OUT_OF_RANGE("Node '{nodeId}': {setting} must be a number from {min} to {max}."),
    AGENT_STEP_SETTING_TEXT_INVALID("Node '{nodeId}': {setting} must be text."),
    AGENT_FOR_EACH_STEPS_MISSING("Node '{nodeId}': a For each step lists the steps each branch runs."),
    AGENT_FOR_EACH_ITEMS_SOURCE(
        "Node '{nodeId}': a For each step runs over a fixed list of items or itemsFrom a key, one of the two."
    ),
    AGENT_FOR_EACH_ITEMS_NOT_LIST("Node '{nodeId}': items is a list."),
    AGENT_FOR_EACH_ITEMS_FROM_INVALID("Node '{nodeId}': itemsFrom names the key that holds the list."),
    AGENT_FOR_EACH_SAVES_INVALID(
        "Node '{nodeId}': saves names the key its results go to (letters, digits and _), never the answer."
    ),
    AGENT_FOR_EACH_TOO_MANY_ITEMS("Node '{nodeId}' has {count} items; it runs at most {max}."),
    AGENT_FOR_EACH_BLIND_INVALID(
        "Node '{nodeId}': blind names the key its shuffled results without their items go to " +
            "(letters, digits and _), not saves."
    ),
    AGENT_FOR_EACH_KEYED_VENDORS_NEED_ITEMS(
        "Node '{nodeId}': minKeyedVendors needs a fixed list of items that name their vendor."
    ),
    AGENT_LOOP_STEPS_MISSING("Node '{nodeId}': a Loop step lists the steps each pass runs."),
    AGENT_LOOP_EXIT_MISSING("Node '{nodeId}': a Loop step needs an exit route."),
    AGENT_LOOP_EXIT_KEY_MISSING("Node '{nodeId}': the exit route names the key it checks."),
    AGENT_LOOP_EXIT_TYPE_INVALID("Node '{nodeId}': the exit route's type is value, bool or list_empty (got {type})."),
    AGENT_LOOP_EXIT_VALUE_MISSING(
        "Node '{nodeId}': an exit route by value names the value (or values) that end the loop."
    ),
    AGENT_LOOP_MAX_PASSES_MISSING("Node '{nodeId}': a Loop step needs a pass cap (maxPasses)."),
    AGENT_PARALLEL_BRANCHES_INVALID(
        "Node '{nodeId}': a Parallel step needs two or more branches, each a list of step ids."
    ),
    AGENT_PARALLEL_JOIN_MISSING("Node '{nodeId}': a Parallel step names the keys its join waits for."),
    AGENT_ROUTE_PATHS_MISSING("Route “{name}” needs at least one path."),
    AGENT_ROUTE_PATH_ID_MISSING("Route “{name}”: path {index} needs an id."),
    AGENT_ROUTE_PATH_ID_RESERVED("Route “{name}”: path {index} can't be called __default__, which is Otherwise."),
    AGENT_ROUTE_PATH_ID_DUPLICATE("Route “{name}” has two paths called “{path}”."),
    AGENT_ROUTE_PATH_KEY_MISSING("Route “{name}”: path “{path}” needs a key to check."),
    AGENT_ROUTE_PATH_OP_INVALID("Route “{name}”: path “{path}” has an unknown comparison “{op}”; use one of {allowed}."),
    AGENT_ROUTE_PATH_VALUE_MISSING("Route “{name}”: path “{path}” needs a value to compare with."),
    AGENT_ROUTE_PATH_VALUE_NOT_NUMBER("Route “{name}”: path “{path}” compares with a number, and “{value}” isn't one."),
    AGENT_ROUTE_EDGES_INVALID("Route “{name}” leads on only through its paths and Otherwise."),
    AGENT_APPROVAL_EDGE_NOT_FROM_APPROVAL("Step “{name}” routes on an approval, which only an Approval step can do."),
    AGENT_APPROVAL_EDGES_INVALID("Approval “{name}” leads on only through Approved, Not approved and, when it sends back, Ask for changes."),
    AGENT_APPROVAL_SHOW_MISSING("Approval “{name}” needs the step whose response it shows."),
    AGENT_APPROVAL_SHOW_NOT_EARLIER("Approval “{name}” can only show a step that runs before it."),
    AGENT_APPROVAL_SHOW_NO_RESPONSE("Approval “{name}” can only show an LLM or Coding agent step's response."),
    AGENT_APPROVAL_SEND_BACK_INVALID("Approval “{name}” can only send back to an LLM step that runs before it, at or before the step it shows."),
    AGENT_APPROVAL_CHANGES_ROUTE_MISMATCH("Approval “{name}”: Ask for changes must go to its Send back step, and only when it has one."),
    AGENT_APPROVAL_ROUNDS_INVALID("Approval “{name}”: Rounds must be a whole number from 1 to 5."),
    AGENT_APPROVAL_IN_FLOW_STEP("Step “{stepId}” is an Approval step, which can't go inside For each, Parallel or Loop: steps there can't pause."),
    AGENT_ASK_BEFORE_INVALID("Step “{name}”: Ask before using must be a list of tool names."),
    AGENT_ASK_BEFORE_NOT_LISTED("Step “{name}” asks before using {tool}, which isn't one of its tools."),
    AGENT_ASK_BEFORE_NOT_ALLOWED("Step “{name}” can't ask before using {tool}: that tool already asks the person."),
    AGENT_ASK_BEFORE_IN_FLOW_STEP("Step “{name}” is inside For each, Parallel or Loop, where a step can't pause, so it can't ask before using a tool."),
    AGENT_ROUTE_OTHERWISE_MISSING("Route “{name}” needs an Otherwise path."),
    AGENT_ROUTE_PATH_UNKNOWN("Route “{name}” leads on from “{path}”, which isn't one of its paths."),
    AGENT_ROUTE_PATH_UNCONNECTED("Route “{name}”: connect path “{path}” to a step or End."),
    AGENT_STEP_READS_ITEM_OUTSIDE_FOR_EACH(
        "Step '{stepId}' reads {placeholder}, but {item…} is only for steps inside a For each step."
    ),
    AGENT_STEP_READS_BEFORE_WRITTEN("Step '{stepId}' reads '{key}' before every path to it has written it."),
    AGENT_STEP_READS_UNWRITTEN("Step '{stepId}' reads '{key}', which no step writes."),
    AGENT_STEP_USES_ITEM_OUTSIDE_FOR_EACH(
        "Step '{stepId}' uses {item…} in {field}, but {item…} is only for steps inside a For each step."
    ),
    AGENT_LOOP_EXIT_KEY_UNWRITTEN("Step '{stepId}' exits on '{key}', which none of its steps writes."),
    AGENT_STEP_ROUTES_BEFORE_WRITTEN("Step '{stepId}' routes on '{key}' before every path to it has written it."),
    AGENT_STEP_ROUTES_ON_UNWRITTEN("Step '{stepId}' routes on '{key}', which no step writes."),
    AGENT_ROUTE_READS_BEFORE_WRITTEN("Route “{name}” checks “{key}” before every path to it has written it."),
    AGENT_ROUTE_READS_UNWRITTEN("Route “{name}” checks “{key}”, which no step writes."),
    AGENT_STEP_ENDS_WITHOUT_ANSWER("Step '{stepId}' ends the run on a path where no step writes the answer."),
    AGENT_BRANCHES_WRITE_SAME_KEY(
        "Step '{stepId}': branches {first} and {second} both write '{key}'; each branch writes its own keys."
    ),
    AGENT_NODE_TYPE_UNKNOWN("Node '{node}' has unknown node type '{nodeType}'. Allowed types: {allowed}."),
    AGENT_NODE_HELPER_UNKNOWN("Node '{nodeId}' lists unknown helper '{helperId}'."),
    AGENT_NODE_PRESET_TYPE_UNKNOWN("Preset '{name}' has unknown node type '{nodeType}'. Allowed types: {allowed}."),
    /** A developer API key writing an agent that has, or would have, a Coding step: the step runs on the user's Mac. */
    AGENT_CODING_STEP_NEEDS_SESSION("Step '{nodeId}' is a Coding step, which runs on your Mac: change its agent while signed in to the app, not with an API key."),
    /** A developer API key changing an instruction, part or helper that can steer a Coding step ([com.genflowly.service.DeveloperKeyWrites]). */
    AGENT_CODING_INPUT_NEEDS_SESSION("This can steer a Coding step, which runs on your Mac: while your account has an agent with one, or while it is shared, change it while signed in to the app, not with an API key."),
}
