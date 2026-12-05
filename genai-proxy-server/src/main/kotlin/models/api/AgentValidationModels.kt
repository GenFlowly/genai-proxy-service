package com.genflowly.models.api

import kotlinx.serialization.Serializable

/**
 * One problem with an agent: the step it is on (null for the whole agent),
 * the field, what to fix, and, for an agent spec, the line it is on.
 */
@Serializable
data class ValidationIssue(
    val stepId: String? = null,
    val field: String? = null,
    val message: String,
    val line: Int? = null,
)

/**
 * A value a step can read: its key, how authors see it, the step that writes
 * it (null for the run's own values), that step's type ("BUILTIN" for the
 * run's own values) and, for an object or list, the fields it holds.
 */
@Serializable
data class ReadableKey(
    val key: String,
    val label: String,
    val sourceStepId: String? = null,
    val sourceType: String,
    val fields: List<String> = emptyList(),
)

/** An agent's issues (all of them), the values each step can read, and what is worth a look but allowed. */
@Serializable
data class AgentValidationResponse(
    val valid: Boolean,
    val issues: List<ValidationIssue>,
    val readableKeys: Map<String, List<ReadableKey>>,
    /** Worth a look but no reason to refuse the agent, e.g. a step listing a tool the owner has since deleted. */
    val warnings: List<ValidationIssue> = emptyList(),
)

/** The 400 body when saving an agent fails validation: every issue, and the first as `error`. */
@Serializable
data class AgentValidationErrorResponse(
    val error: String,
    val issues: List<ValidationIssue>,
)
